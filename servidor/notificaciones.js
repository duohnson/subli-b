import nodemailer from 'nodemailer';
import { sql } from './base.js';
import { mensajeCobro } from './mensajes.js';

class GestorNotificaciones {
  #ejecutando = false;
  #base;
  #entorno;

  constructor(base = sql, entorno = process.env) {
    this.#base = base;
    this.#entorno = entorno;
  }

  async procesar() {
    if (this.#ejecutando) return;
    this.#ejecutando = true;
    try {
      await this.#programarCobrosVencidos();
      await this.#programarAlertas();
      if (!this.#entorno.SMTP_HOST || !this.#entorno.SMTP_FROM) return;
      await this.#enviarPendientes();
      await this.#limpiarSesiones();
    } finally {
      this.#ejecutando = false;
    }
  }

  async #programarCobrosVencidos() {
    const vencidos = await this.#base`SELECT p.id, c.nombre, c.correo, p.total - COALESCE(sum(m.monto), 0) AS saldo FROM pedidos p JOIN clientes c ON c.id = p.cliente_id LEFT JOIN movimientos m ON m.pedido_id = p.id WHERE c.correo IS NOT NULL AND c.correo <> '' AND p.fecha_pago < CURRENT_DATE AND p.estado NOT IN ('cotizacion','cancelado') GROUP BY p.id, c.id HAVING p.total > COALESCE(sum(m.monto), 0)`;
    for (const pedido of vencidos) {
      const mensaje = mensajeCobro(pedido.nombre, pedido.id, `₡${pedido.saldo}`);
      // usar pedido y fecha como clave para no agregar el mismo cobro varias veces en el dia
      await this.#base`INSERT INTO notificaciones (clave, destinatario, asunto, mensaje) VALUES (${`cobro-${pedido.id}-` } || CURRENT_DATE::text, ${pedido.correo}, 'Recordatorio de pago · Subli’B', ${mensaje}) ON CONFLICT DO NOTHING`;
    }
  }

  async #programarAlertas() {
    if (!this.#entorno.CORREO_ADMIN) return;
    const alertas = await this.#base`SELECT 'entrega-' || id AS clave, 'Pedido #' || id || ' por entregar: ' || fecha_prometida AS mensaje FROM pedidos WHERE fecha_prometida <= CURRENT_DATE + 1 AND estado IN ('pendiente','produccion','listo')
      UNION ALL SELECT 'inventario-' || id, 'Inventario bajo: ' || nombre || ' ' || color || ' ' || talla FROM inventario WHERE existencias > 0 AND existencias - reservado <= minimo
      UNION ALL SELECT 'recordatorio-' || id, titulo FROM recordatorios WHERE fecha <= CURRENT_DATE + 1 AND NOT completado
      UNION ALL SELECT 'compra-' || c.id, 'Compra #' || c.id || ' con pago vencido' FROM compras c LEFT JOIN movimientos m ON m.compra_id = c.id WHERE c.vencimiento < CURRENT_DATE GROUP BY c.id HAVING c.cantidad * c.costo_unitario > COALESCE(sum(m.monto), 0)`;
    for (const alerta of alertas) {
      await this.#base`INSERT INTO notificaciones (clave, destinatario, asunto, mensaje) VALUES (${alerta.clave + '-'} || CURRENT_DATE::text, ${this.#entorno.CORREO_ADMIN}, 'Recordatorio · Subli’B', ${alerta.mensaje}) ON CONFLICT DO NOTHING`;
    }
  }

  async #enviarPendientes() {
    const transporte = nodemailer.createTransport({
      host: this.#entorno.SMTP_HOST,
      port: Number(this.#entorno.SMTP_PORT || 587),
      secure: this.#entorno.SMTP_SECURE === 'true',
      auth: this.#entorno.SMTP_USER ? { user: this.#entorno.SMTP_USER, pass: this.#entorno.SMTP_PASS } : undefined,
      connectionTimeout: 10000,
      socketTimeout: 20000
    });
    const pendientes = await this.#base`SELECT * FROM notificaciones WHERE enviada IS NULL AND intentos < 5 ORDER BY creado LIMIT 20`;
    for (const pendiente of pendientes) {
      try {
        await transporte.sendMail({ from: this.#entorno.SMTP_FROM, to: pendiente.destinatario, subject: pendiente.asunto, text: pendiente.mensaje });
        await this.#base`UPDATE notificaciones SET enviada = now(), intentos = intentos + 1, error = NULL WHERE id = ${pendiente.id}`;
      } catch {
        await this.#base`UPDATE notificaciones SET intentos = intentos + 1, error = 'No se pudo entregar el correo. Revisá SMTP y el destinatario.' WHERE id = ${pendiente.id}`;
      }
    }
  }

  async #limpiarSesiones() {
    await this.#base`DELETE FROM sesiones WHERE vence < now()`;
  }
}

const gestorNotificaciones = new GestorNotificaciones();
export const procesarNotificaciones = () => gestorNotificaciones.procesar();
