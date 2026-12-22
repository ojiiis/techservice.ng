/**
 * Shared SMTP core (school-style).
 * Env:
 *   SMTP_HOST, SMTP_PORT (587), SMTP_SECURE (false), SMTP_USER, SMTP_PASS
 *   MAIL_FROM  e.g. "TechService <bot@techservice.ng>"
 *   MAIL_ENABLED=true
 *   SITE_URL
 *   ADMIN_NOTIFY_EMAIL  optional BCC/copy for important events
 */
import crypto from 'node:crypto';

let transporter = null;
let nodemailerLoadError = null;

export async function getTransporter() {
  if (transporter) return transporter;
  if (nodemailerLoadError) return null;
  if (String(process.env.MAIL_ENABLED || 'true').toLowerCase() === 'false') return null;
  const host = process.env.SMTP_HOST || '';
  if (!host) return null;
  try {
    const nodemailer = await import('nodemailer');
    transporter = nodemailer.createTransport({
      host,
      port: Number(process.env.SMTP_PORT || 587),
      secure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' }
        : undefined
    });
    return transporter;
  } catch (err) {
    nodemailerLoadError = err;
    console.warn('[mail] nodemailer missing — npm install nodemailer. Email disabled.', err.message);
    return null;
  }
}

export function mailConfigured() {
  return !!(
    process.env.SMTP_HOST &&
    String(process.env.MAIL_ENABLED || 'true').toLowerCase() !== 'false'
  );
}

export function fromAddress(fallback = 'noreply@techservice.ng') {
  return process.env.MAIL_FROM || process.env.SMTP_USER || fallback;
}

export function siteUrl(fallback) {
  return (process.env.SITE_URL || fallback || 'https://techservice.ng').replace(/\/$/, '');
}

export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function htmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function layout({ brand, title, bodyHtml, footerNote }) {
  const b = escapeHtml(brand || 'TechService');
  const t = escapeHtml(title || '');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t}</title></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:Inter,Segoe UI,Arial,sans-serif;color:#e2e8f0">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0f172a;padding:24px 12px">
    <tr><td align="center">
      <table role="presentation" width="100%" style="max-width:560px;background:#1e293b;border:1px solid #334155;border-radius:12px;overflow:hidden">
        <tr><td style="padding:20px 24px;background:linear-gradient(90deg,#0e7490,#1d4ed8);color:#fff;font-weight:700;font-size:16px">${b}</td></tr>
        <tr><td style="padding:24px">
          <h1 style="margin:0 0 12px;font-size:18px;color:#f1f5f9">${t}</h1>
          ${bodyHtml}
        </td></tr>
        <tr><td style="padding:16px 24px;border-top:1px solid #334155;color:#64748b;font-size:12px">
          ${footerNote ? escapeHtml(footerNote) : `You received this because of activity on ${b}.`}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

/**
 * Low-level send. Returns { ok, skipped?, error? }.
 * Optional pool + logEmail for school-style email_log table.
 */
export async function sendMail({
  to,
  subject,
  html,
  text,
  from,
  pool,
  logFn,
  template_key,
  meta
}) {
  const toEmail = String(to || '').trim().toLowerCase();
  if (!toEmail) return { ok: false, error: 'No recipient' };

  if (!mailConfigured()) {
    if (typeof logFn === 'function') {
      await logFn(pool, {
        to_email: toEmail,
        subject,
        template_key,
        status: 'skipped',
        error_message: 'MAIL not configured (SMTP_HOST / MAIL_ENABLED)',
        meta
      }).catch(() => {});
    }
    return { ok: false, skipped: true, error: 'Email not configured' };
  }

  const transport = await getTransporter();
  if (!transport) {
    if (typeof logFn === 'function') {
      await logFn(pool, {
        to_email: toEmail,
        subject,
        template_key,
        status: 'skipped',
        error_message: nodemailerLoadError?.message || 'No transporter',
        meta
      }).catch(() => {});
    }
    return { ok: false, skipped: true, error: 'Transporter unavailable' };
  }

  try {
    await transport.sendMail({
      from: from || fromAddress(),
      to: toEmail,
      subject,
      html,
      text: text || htmlToText(html)
    });
    if (typeof logFn === 'function') {
      await logFn(pool, {
        to_email: toEmail,
        subject,
        template_key,
        status: 'sent',
        meta
      }).catch(() => {});
    }
    const copy = process.env.ADMIN_NOTIFY_EMAIL;
    if (copy && copy.toLowerCase() !== toEmail) {
      try {
        await transport.sendMail({
          from: from || fromAddress(),
          to: copy,
          subject: `[copy] ${subject}`,
          html,
          text: text || htmlToText(html)
        });
      } catch {
        /* non-fatal */
      }
    }
    return { ok: true };
  } catch (err) {
    console.error('[mail] send failed:', err.message);
    if (typeof logFn === 'function') {
      await logFn(pool, {
        to_email: toEmail,
        subject,
        template_key,
        status: 'failed',
        error_message: err.message,
        meta
      }).catch(() => {});
    }
    return { ok: false, error: err.message };
  }
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}
