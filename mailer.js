import nodemailer from 'nodemailer'
import fs from 'node:fs'
import path from 'node:path'

// Автоматически читаем файл .env, если он существует в корне проекта
function loadEnv() {
  try {
    const envFile = path.resolve(process.cwd(), '.env')
    if (fs.existsSync(envFile)) {
      const content = fs.readFileSync(envFile, 'utf8')
      for (const rawLine of content.split('\n')) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const eqIdx = line.indexOf('=')
        if (eqIdx !== -1) {
          const key = line.slice(0, eqIdx).trim()
          let val = line.slice(eqIdx + 1).trim()
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1)
          }
          if (!process.env[key]) {
            process.env[key] = val
          }
        }
      }
    }
  } catch (e) {
    // ignore
  }
}

loadEnv()

// Отправка через Resend HTTP API (порт 443 — никогда не блокируется на Render)
async function sendViaResend(apiKey, { to, subject, html }) {
  const fromEmail = process.env.RESEND_FROM || 'VeloQuest <onboarding@resend.dev>'
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey.trim()}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [to],
      subject,
      html
    })
  })

  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data.message || `Resend HTTP ${response.status}`)
  }
  return { id: data.id }
}

// Отправка через Brevo HTTP API (порт 443 — никогда не блокируется на Render)
async function sendViaBrevo(apiKey, { to, subject, html }) {
  const senderEmail = process.env.BREVO_FROM || process.env.SMTP_USER || 'nazarpedan70@gmail.com'
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'accept': 'application/json',
      'api-key': apiKey.trim(),
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      sender: { name: 'VeloQuest Бишкек', email: senderEmail },
      to: [{ email: to }],
      subject,
      htmlContent: html
    })
  })

  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data.message || `Brevo HTTP ${response.status}`)
  }
  return { id: data.messageId }
}

function getTransporter() {
  loadEnv() // перепроверяем при каждом запросе на случай изменения .env
  const user = process.env.SMTP_USER || process.env.GMAIL_USER || ''
  const pass = process.env.SMTP_PASS || process.env.GMAIL_PASS || process.env.GMAIL_APP_PASSWORD || ''
  const host = process.env.SMTP_HOST || 'smtp.gmail.com'
  const port = parseInt(process.env.SMTP_PORT || '465', 10)

  if (user && pass && user !== 'ваша_почта@gmail.com') {
    return nodemailer.createTransport({
      service: host.includes('gmail') ? 'gmail' : undefined,
      host,
      port,
      secure: port === 465,
      auth: {
        user,
        pass: pass.replace(/\s+/g, '') // удаляем пробелы, если скопировано из Google паролей приложений
      }
    })
  }
  return null
}

function escapeHtml(str) {
  if (!str) return ''
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export async function sendVerificationEmail({ to, code, type, deviceName = '' }) {
  loadEnv()

  const isReset = type === 'reset'
  const isLogin2FA = type === 'login_2fa'

  const subject = isReset
    ? `VeloQuest — Код для восстановления пароля: ${code}`
    : isLogin2FA
      ? `VeloQuest — Код подтверждения входа: ${code}`
      : `VeloQuest — Код подтверждения: ${code}`

  const emailHeading = isReset
    ? 'Восстановление доступа к аккаунту'
    : isLogin2FA
      ? 'Вход с нового устройства'
      : 'Подтверждение регистрации'

  const safeDeviceName = escapeHtml(deviceName)
  const emailDescription = isReset
    ? 'Вы запросили сброс пароля для вашего профиля в VeloQuest. Введите проверочный код ниже на сайте:'
    : isLogin2FA
      ? `Зафиксирован вход в ваш аккаунт VeloQuest с нового устройства${safeDeviceName ? ` (<strong>${safeDeviceName}</strong>)` : ''}. Введите этот 6-значный код для завершения входа:`
      : 'Вы регистрируетесь в VeloQuest. Для подтверждения вашей почты введите проверочный код:'

  const html = `
    <!DOCTYPE html>
    <html lang="ru">
    <head>
      <meta charset="utf-8">
      <title>${subject}</title>
    </head>
    <body style="margin: 0; padding: 20px; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
      <div style="max-width: 520px; margin: 0 auto; background: #ffffff; border-radius: 20px; overflow: hidden; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08); border: 1px solid #e2e8f0;">
        
        <!-- Шапка письма -->
        <div style="background: linear-gradient(135deg, #090d16 0%, #1e293b 100%); padding: 30px 24px; text-align: center; border-bottom: 3px solid #06b6d4;">
          <h1 style="color: #ffffff; font-size: 26px; margin: 0; font-weight: 900; letter-spacing: -0.5px;">
            🚴 Velo<span style="color: #06b6d4;">Quest</span>
          </h1>
          <p style="color: #94a3b8; font-size: 13px; margin: 8px 0 0 0; letter-spacing: 0.3px;">
            Безопасная велонавигация и сообщество Бишкека
          </p>
        </div>

        <!-- Тело письма -->
        <div style="padding: 36px 30px; text-align: center;">
          <h2 style="font-size: 20px; color: #0f172a; margin: 0 0 12px 0; font-weight: 800;">
            ${emailHeading}
          </h2>
          <p style="font-size: 14.5px; color: #475569; line-height: 1.55; margin: 0 0 26px 0;">
            ${emailDescription}
          </p>

          <!-- Блок с крупным кодом -->
          <div style="background: #f0fdfa; border: 2px dashed #06b6d4; border-radius: 16px; padding: 18px 28px; margin: 0 auto 26px auto; display: inline-block;">
            <span style="font-family: 'Courier New', Courier, monospace; font-size: 36px; font-weight: 900; letter-spacing: 8px; color: #0891b2;">
              ${code}
            </span>
          </div>

          <p style="font-size: 12.5px; color: #64748b; margin: 0 0 12px 0; line-height: 1.5;">
            ⏱️ Код действителен в течение <strong>10 минут</strong>.<br>
            Никому не сообщайте этот код во избежание взлома.
          </p>
          <p style="font-size: 11.5px; color: #94a3b8; margin: 0;">
            Если вы не совершали это действие, просто проигнорируйте письмо.
          </p>
        </div>

        <!-- Подвал письма -->
        <div style="background: #f8fafc; border-top: 1px solid #e2e8f0; padding: 18px 24px; text-align: center;">
          <p style="color: #94a3b8; font-size: 12px; margin: 0;">
            © ${new Date().getFullYear()} VeloQuest Бишкек · Кыргызстан
          </p>
        </div>

      </div>
    </body>
    </html>
  `

  // 1. Приоритет: Brevo HTTP API (порт 443 — отправляет на любые почты без блокировок)
  const brevoKey = process.env.BREVO_API_KEY
  if (brevoKey) {
    try {
      const res = await sendViaBrevo(brevoKey, { to, subject, html })
      console.log(`[VeloQuest Mailer] Письмо отправлено через Brevo API на ${to} (ID: ${res.id})`)
      return { ok: true, sent: true, messageId: res.id }
    } catch (err) {
      console.error(`[VeloQuest Mailer] Ошибка Brevo API для ${to}:`, err.message)
      // Если есть Resend, пробуем его как запасной вариант
      if (!process.env.RESEND_API_KEY) {
        return { ok: false, sent: false, error: `Ошибка отправки письма через Brevo: ${err.message}`, code }
      }
    }
  }

  // 2. Запасной вариант: Resend HTTP API (порт 443)
  const resendKey = process.env.RESEND_API_KEY
  if (resendKey) {
    try {
      const res = await sendViaResend(resendKey, { to, subject, html })
      console.log(`[VeloQuest Mailer] Письмо отправлено через Resend API на ${to} (ID: ${res.id})`)
      return { ok: true, sent: true, messageId: res.id }
    } catch (err) {
      console.error(`[VeloQuest Mailer] Ошибка Resend API для ${to}:`, err.message)
      return { ok: false, sent: false, error: `Ошибка отправки письма через Resend: ${err.message}`, code }
    }
  }

  // 3. Fallback: SMTP (Gmail nodemailer — работает локально)
  const activeTransporter = getTransporter()

  if (!activeTransporter) {
    const errorMsg = 'Почтовый сервер ещё не настроен: укажите RESEND_API_KEY или SMTP_USER и SMTP_PASS в файле .env (или в панели Render)'
    console.warn(`[VeloQuest Mailer] ${errorMsg}. Код для ${to}: ${code}`)
    return {
      ok: false,
      sent: false,
      error: errorMsg,
      code
    }
  }

  try {
    const user = process.env.SMTP_USER || process.env.GMAIL_USER
    const info = await activeTransporter.sendMail({
      from: `"VeloQuest Бишкек" <${user}>`,
      to,
      subject,
      html
    })
    console.log(`[VeloQuest Mailer] Письмо успешно отправлено на ${to} (Message ID: ${info.messageId})`)
    return { ok: true, sent: true, messageId: info.messageId }
  } catch (err) {
    console.error(`[VeloQuest Mailer] Ошибка отправки на ${to}:`, err.message)
    return { ok: false, sent: false, error: `Ошибка отправки письма: ${err.message}`, code }
  }
}
