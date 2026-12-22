/**
 * Central admin (techservice.ng) mail — admin OTP + activity notices.
 */
import {
  sendMail,
  mailConfigured,
  layout,
  escapeHtml,
  siteUrl
} from './shared-mail-core.mjs';

const BRAND = process.env.MAIL_BRAND || 'TechService Central';

export { mailConfigured, sendMail };

export async function sendAdminOtp(admin, code) {
  if (!admin?.email) return { ok: false, error: 'No admin email' };
  const html = layout({
    brand: BRAND,
    title: 'Login code',
    bodyHtml: `
      <p style="color:#cbd5e1;font-size:15px">Hi ${escapeHtml(admin.display_name || admin.username)},</p>
      <p style="color:#cbd5e1;font-size:15px">Your one-time code for Central Admin:</p>
      <p style="text-align:center;margin:24px 0">
        <span style="font-size:28px;letter-spacing:6px;font-weight:800;color:#22d3ee">${escapeHtml(code)}</span>
      </p>
      <p style="color:#94a3b8;font-size:13px">Do not share this code.</p>
    `
  });
  return sendMail({
    to: admin.email,
    subject: `${code} is your Central Admin login code`,
    html,
    template_key: 'central_admin_otp'
  });
}

export async function sendAdminActivityNotice(admin, summary) {
  if (!admin?.email) return { ok: false, skipped: true };
  const html = layout({
    brand: BRAND,
    title: 'Activity notice',
    bodyHtml: `<p style="color:#cbd5e1;font-size:14px;white-space:pre-wrap">${escapeHtml(summary)}</p>
      <p style="margin-top:16px"><a href="${escapeHtml(siteUrl('https://techservice.ng') + '/admin')}" style="color:#22d3ee">Open Central Admin</a></p>`
  });
  return sendMail({
    to: admin.email,
    subject: 'Central admin activity',
    html,
    template_key: 'central_admin_activity'
  });
}

export default { mailConfigured, sendMail, sendAdminOtp, sendAdminActivityNotice };
