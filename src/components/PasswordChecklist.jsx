import { Check, X } from 'lucide-react'

export function validatePasswordStandard(password) {
  if (!password || typeof password !== 'string') return false
  if (/[а-яёА-ЯЁ]/.test(password)) return false // русские буквы запрещены
  const hasMinLength = password.length >= 8
  const hasNumber = /\d/.test(password)
  const hasUppercase = /[A-Z]/.test(password)
  return hasMinLength && hasNumber && hasUppercase
}

export function PasswordChecklist({ password }) {
  const pass = password || ''
  const hasMinLength = pass.length >= 8
  const hasUppercase = /[A-Z]/.test(pass)
  const hasNumber = /\d/.test(pass)
  const hasNoCyrillic = !/[а-яёА-ЯЁ]/.test(pass)

  const score = [hasMinLength, hasUppercase, hasNumber, hasNoCyrillic && pass.length > 0].filter(Boolean).length

  return (
    <div className="password-checklist-box">
      <div className="password-strength-bar-wrap">
        <div className={`password-strength-bar level-${Math.min(3, Math.floor((score / 4) * 3))}`} />
        <span className="password-strength-label">
          {score <= 1 && 'Слишком простой'}
          {score === 2 && 'Слабый пароль'}
          {score === 3 && 'Хороший пароль'}
          {score === 4 && 'Надёжный пароль 👍'}
        </span>
      </div>
      <div className="password-rules-list">
        <div className={`password-rule-item ${hasMinLength ? 'met' : ''}`}>
          {hasMinLength ? <Check size={12} strokeWidth={3} className="rule-icon check" /> : <span className="rule-dot" />}
          <span>Минимум 8 символов</span>
        </div>
        <div className={`password-rule-item ${hasUppercase ? 'met' : ''}`}>
          {hasUppercase ? <Check size={12} strokeWidth={3} className="rule-icon check" /> : <span className="rule-dot" />}
          <span>Заглавная латинская буква A-Z</span>
        </div>
        <div className={`password-rule-item ${hasNumber ? 'met' : ''}`}>
          {hasNumber ? <Check size={12} strokeWidth={3} className="rule-icon check" /> : <span className="rule-dot" />}
          <span>Хотя бы одна цифра</span>
        </div>
        <div className={`password-rule-item ${hasNoCyrillic && pass.length > 0 ? 'met' : (pass && !hasNoCyrillic ? 'error' : '')}`}>
          {hasNoCyrillic && pass.length > 0 ? (
            <Check size={12} strokeWidth={3} className="rule-icon check" />
          ) : pass && !hasNoCyrillic ? (
            <X size={12} strokeWidth={3} className="rule-icon error" color="#ef4444" />
          ) : (
            <span className="rule-dot" />
          )}
          <span>Без русских букв, только латиница</span>
        </div>
      </div>
      {pass && !hasNoCyrillic && (
        <div className="password-cyrillic-warning">
          ⚠️ В пароле обнаружены русские буквы! Переключите раскладку на английский язык.
        </div>
      )}
    </div>
  )
}

