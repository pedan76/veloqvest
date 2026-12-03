import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import nodemailer from 'nodemailer'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
let envLoaded = false

function loadEnvOnce() {
  if (envLoaded) return
  envLoaded = true
  try {
    const envPath = path.join(__dirname, '.env')
    if (!fs.existsSync(envPath)) return
    const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx <= 0) continue
      const key = trimmed.slice(0, eqIdx).trim()
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^(['"])(.*)\1$/, '$2')
      if (!process.env[key]) {
        process.env[key] = val
      }
    }
  } catch {
    // Optional .env file may be absent in managed hosting environments
  }
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function isEmailConfigured() {
  loadEnvOnce()
  return Boolean(
    process.env.BREVO_API_KEY ||
    process.env.RESEND_API_KEY ||
    (process.env.SMTP_USER && process.env.SMTP_PASS)
  )
}

function buildEmailContent({ code, type, deviceName, ip, name }) {
  const safeCode = escapeHtml(code)
  const safeName = escapeHtml(name || 'велосипедист')
  const safeDevice = escapeHtml(deviceName || 'Новое устройство')
  const safeIp = escapeHtml(ip || '')

  let subject = 'VeloQuest — Код подтверждения'
  let heading = 'Подтверждение действия'
  let intro = `Здравствуйте, ${safeName}! Используйте этот одноразовый код в VeloQuest:`

  if (type === 'register') {
    subject = 'VeloQuest — Подтверждение регистрации'
    heading = 'Добро пожаловать в VeloQuest'
    intro = `Здравствуйте, ${safeName}! Для завершения регистрации введите код подтверждения:`
  } else if (type === 'reset') {
    subject = 'VeloQuest — Сброс пароля'
    heading = 'Восстановление доступа'
    intro = 'Вы запросили сброс пароля. Если это были не вы, просто проигнорируйте это письмо.'
  } else if (type === 'login_2fa') {
    subject = 'VeloQuest — Код входа в аккаунт (2FA)'
    heading = 'Подтверждение входа'
    intro = `Зафиксирован вход с устройства: <strong>${safeDevice}</strong>${safeIp ? ` (IP: ${safeIp})` : ''}.`
  }

  const html = `
  <div style="font-family:Inter,Arial,sans-serif;background:#f4f5f7;padding:24px;color:#111827;">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb;">
      <div style="background:#222024;padding:18px 24px;color:#ffffff;font-weight:800;font-size:18px;">
        <span style="color:#FFC72C;">Velo</span>Quest
      </div>
      <div style="padding:24px;">
        <h2 style="margin:0 0 12px;font-size:18px;color:#111827;">${heading}</h2>
        <p style="margin:0 0 18px;font-size:14px;line-height:1.5;color:#4b5563;">${intro}</p>
        <div style="background:#f9fafb;border:2px dashed #ffc72c;border-radius:12px;padding:16px;text-align:center;font-size:30px;font-weight:800;letter-spacing:6px;color:#111827;">
          ${safeCode}
        </div>
        <p style="margin:18px 0 0;font-size:12px;color:#6b7280;">Код действует 10 минут. Никому не сообщайте этот код.</p>
      </div>
    </div>
  </div>`.trim()

  const text = `${heading}\nВаш одноразовый код VeloQuest: ${code}\nКод действует 10 минут. Никому не сообщайте этот код.`
  return { subject, html, text }
}

export async function sendVerificationEmail({ to, code, type = 'register', deviceName = '', ip = '', name = '' }) {
  loadEnvOnce()
  const recipient = String(to || '').trim().toLowerCase()
  if (!recipient) {
    return { sent: false, error: 'Не указан email получателя.' }
  }

  const { subject, html, text } = buildEmailContent({ code, type, deviceName, ip, name })
  const senderAddress = process.env.EMAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER || 'noreply@veloquest.local'

  // 1. Brevo HTTP API
  if (process.env.BREVO_API_KEY) {
    try {
      const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'accept': 'application/json',
          'content-type': 'application/json',
          'api-key': process.env.BREVO_API_KEY
        },
        body: JSON.stringify({
          sender: { name: 'VeloQuest', email: senderAddress },
          to: [{ email: recipient }],
          subject,
          htmlContent: html,
          textContent: text
        })
      })
      if (resp.ok) return { sent: true, provider: 'brevo' }
      const errBody = await resp.text().catch(() => '')
      console.warn('[VeloQuest Mailer] Brevo error:', resp.status, errBody.slice(0, 160))
    } catch (err) {
      console.warn('[VeloQuest Mailer] Brevo request failed:', err.message)
    }
  }

  // 2. Resend HTTP API
  if (process.env.RESEND_API_KEY) {
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.RESEND_API_KEY}`
        },
        body: JSON.stringify({
          from: `VeloQuest <${senderAddress}>`,
          to: [recipient],
          subject,
          html,
          text
        })
      })
      if (resp.ok) return { sent: true, provider: 'resend' }
      const errBody = await resp.text().catch(() => '')
      console.warn('[VeloQuest Mailer] Resend error:', resp.status, errBody.slice(0, 160))
    } catch (err) {
      console.warn('[VeloQuest Mailer] Resend request failed:', err.message)
    }
  }

  // 3. SMTP (e.g. Gmail App Password)
  if (process.env.SMTP_USER && process.env.SMTP_PASS) {
    try {
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST || 'smtp.gmail.com',
        port: Number(process.env.SMTP_PORT || 587),
        secure: Number(process.env.SMTP_PORT) === 465,
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS
        }
      })
      await transporter.sendMail({
        from: `"VeloQuest" <${senderAddress}>`,
        to: recipient,
        subject,
        text,
        html
      })
      return { sent: true, provider: 'smtp' }
    } catch (err) {
      console.warn('[VeloQuest Mailer] SMTP error:', err.message)
    }
  }

  return {
    sent: false,
    error: 'Почтовый сервис не настроен или временно недоступен.'
  }
}
