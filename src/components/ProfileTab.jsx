import { useRef, useState } from 'react'
import {
  User,
  LogOut,
  Eye,
  EyeOff,
  Bike,
  ShieldCheck,
  Smartphone,
  Trash2,
  Download,
  Upload,
  CheckCircle2,
  AlertTriangle,
  Sun,
  Moon,
  Award,
  Timer,
  Navigation
} from 'lucide-react'
import { PasswordChecklist } from './PasswordChecklist.jsx'
import { FriendsChatSection } from './FriendsChatSection.jsx'
import { formatRideTime } from '../utils/geo.js'
import { apiExportAccountBackup, apiImportAccountBackup } from '../api.js'

export default function ProfileTab({
  currentUser,
  serverStats,
  bikeTypes = [],
  theme,
  onToggleTheme,
  authMode,
  setAuthMode,
  authError,
  setAuthError,
  authSuccess,
  setAuthSuccess,
  loginLoading,
  twoFactorChallenge,
  setTwoFactorChallenge,
  twoFactorCode,
  setTwoFactorCode,
  twoFactorLoading,
  twoFactorError,
  twoFactorInfo,
  handleLogin,
  handleConfirm2FA,
  handleResend2FA,
  regUsername,
  setRegUsername,
  regName,
  setRegName,
  regEmail,
  setRegEmail,
  regPassword,
  setRegPassword,
  regBikeModel,
  setRegBikeModel,
  showPassword,
  setShowPassword,
  handleRegister,
  verifyCode,
  setVerifyCode,
  verifyLoading,
  handleConfirmRegistration,
  resetStep,
  setResetStep,
  resetEmail,
  setResetEmail,
  resetCode,
  setResetCode,
  resetNewPassword,
  setResetNewPassword,
  resetRepeatPassword,
  setResetRepeatPassword,
  resetLoading,
  showResetPassword,
  setShowResetPassword,
  handleSendResetCode,
  handleConfirmPasswordReset,
  editName,
  setEditName,
  editBikeModel,
  setEditBikeModel,
  profileSavedMsg,
  profileError,
  saveUsername,
  trustedDevices = [],
  onRevokeDevice,
  onLogout,
  activeRouteMeta,
  onSearchRouteFromChat,
  onRoutesImported
}) {
  const [loginEmail, setLoginEmail] = useState('')
  const [loginPassword, setLoginPassword] = useState('')
  const [trustDevice, setTrustDevice] = useState(true)
  const [backupNotice, setBackupNotice] = useState({ type: '', text: '' })
  const importInputRef = useRef(null)

  async function handleExportBackup() {
    setBackupNotice({ type: '', text: '' })
    try {
      const data = await apiExportAccountBackup()
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `veloquest-backup-${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      URL.revokeObjectURL(url)
      setBackupNotice({ type: 'ok', text: `Экспортировано маршрутов: ${data.routes?.length || 0}` })
    } catch (err) {
      setBackupNotice({ type: 'error', text: err.message || 'Ошибка экспорта' })
    }
  }

  async function handleImportFile(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      const parsed = JSON.parse(text)
      const isArrayFormat = Array.isArray(parsed)
      const routes = isArrayFormat ? parsed : parsed?.routes
      if (!Array.isArray(routes)) {
        setBackupNotice({ type: 'error', text: 'Файл не содержит массив маршрутов.' })
        return
      }
      const res = await apiImportAccountBackup(isArrayFormat ? { version: '2.0', routes } : parsed)
      const details = [
        `маршрутов: ${res.imported || 0}`,
        res.restoredMessages ? `сообщений: ${res.restoredMessages}` : '',
        res.sentFriendRequests ? `заявок в друзья: ${res.sentFriendRequests}` : '',
        res.restoredSettings ? 'настройки восстановлены' : ''
      ].filter(Boolean).join(', ')
      setBackupNotice({ type: 'ok', text: `Импорт завершён (${details})` })
      if (onRoutesImported) onRoutesImported(parsed?.settings || parsed?.user?.settings || null)
    } catch (err) {
      setBackupNotice({ type: 'error', text: err.message || 'Некорректный JSON файл' })
    }
  }

  return (
    <div className="tab-page profile-page">
      {!currentUser ? (
        <div className="vq-card auth-card">
          <div className="tab-card-header">
            <div className="tab-title-group">
              <User size={22} className="accent-icon" />
              <div>
                <h2>Аккаунт VeloQuest</h2>
                <p className="muted-caption">Сохраняйте маршруты, общайтесь с друзьями и синхронизируйте заезды</p>
              </div>
            </div>
            <button type="button" className="vq-btn-ghost" onClick={onToggleTheme} title="Сменить тему">
              {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
              <span>{theme === 'dark' ? 'Светлая' : 'Тёмная'}</span>
            </button>
          </div>

          <div className="auth-mode-tabs">
            <button
              type="button"
              className={`auth-tab-btn ${authMode === 'login' || authMode === 'reset' ? 'active' : ''}`}
              onClick={() => {
                setAuthMode('login')
                setAuthError('')
                setAuthSuccess('')
                setTwoFactorChallenge(null)
              }}
            >
              Вход
            </button>
            <button
              type="button"
              className={`auth-tab-btn ${authMode === 'register' ? 'active' : ''}`}
              onClick={() => {
                setAuthMode('register')
                setAuthError('')
                setAuthSuccess('')
              }}
            >
              Регистрация
            </button>
          </div>

          {authError && (
            <div className="vq-alert error">
              <AlertTriangle size={16} />
              <span>{authError}</span>
            </div>
          )}
          {authSuccess && (
            <div className="vq-alert success">
              <CheckCircle2 size={16} />
              <span>{authSuccess}</span>
            </div>
          )}

          {authMode === 'login' && (
            twoFactorChallenge ? (
              <form
                className="auth-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  handleConfirm2FA(twoFactorCode, trustDevice)
                }}
              >
                <div className="twofa-box">
                  <ShieldCheck size={22} className="accent-icon" />
                  <div>
                    <strong>Двухфакторная защита</strong>
                    <p>Мы отправили 6-значный код входа на {twoFactorChallenge.maskedEmail}</p>
                  </div>
                </div>
                {twoFactorError && <div className="vq-alert error">{twoFactorError}</div>}
                {twoFactorInfo && <div className="vq-alert success">{twoFactorInfo}</div>}
                <label className="vq-field">
                  <span>Код подтверждения из письма</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    className="vq-input code-input"
                    value={twoFactorCode}
                    onChange={(e) => setTwoFactorCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="000000"
                    required
                  />
                </label>
                <label className="vq-checkbox-row">
                  <input
                    type="checkbox"
                    checked={trustDevice}
                    onChange={(e) => setTrustDevice(e.target.checked)}
                  />
                  <span>Доверять этому устройству 60 дней</span>
                </label>
                <div className="auth-btn-row">
                  <button type="submit" className="vq-btn-primary" disabled={twoFactorLoading}>
                    {twoFactorLoading ? 'Проверка...' : 'Подтвердить вход'}
                  </button>
                  <button type="button" className="vq-btn-secondary" onClick={handleResend2FA}>
                    Отправить снова
                  </button>
                </div>
              </form>
            ) : (
              <form
                className="auth-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  handleLogin(loginEmail, loginPassword)
                }}
              >
                <label className="vq-field">
                  <span>Email или никнейм</span>
                  <input
                    type="text"
                    className="vq-input"
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    placeholder="rider@example.com"
                    required
                  />
                </label>
                <label className="vq-field">
                  <span>Пароль</span>
                  <div className="pw-input-wrap">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      className="vq-input"
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      placeholder="Введите пароль"
                      required
                    />
                    <button
                      type="button"
                      className="pw-eye-btn"
                      onClick={() => setShowPassword((p) => !p)}
                      aria-label="Показать или скрыть пароль"
                    >
                      {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                    </button>
                  </div>
                </label>
                <div className="auth-forgot-row">
                  <button
                    type="button"
                    className="auth-link-btn"
                    onClick={() => {
                      setAuthMode('reset')
                      setResetStep(1)
                      if (loginEmail.includes('@')) setResetEmail(loginEmail.trim())
                      setAuthError('')
                      setAuthSuccess('')
                    }}
                  >
                    Забыли пароль?
                  </button>
                </div>
                <button type="submit" className="vq-btn-primary auth-submit-btn" disabled={loginLoading}>
                  {loginLoading ? 'Вход...' : 'Войти в VeloQuest'}
                </button>
              </form>
            )
          )}

          {authMode === 'register' && (
            authSuccess && regEmail ? (
              <form className="auth-form" onSubmit={handleConfirmRegistration}>
                <p className="muted-caption">
                  Введите 6-значный код, отправленный на <strong>{regEmail}</strong>:
                </p>
                <label className="vq-field">
                  <span>Код подтверждения</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    className="vq-input code-input"
                    value={verifyCode}
                    onChange={(e) => setVerifyCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="123456"
                    required
                  />
                </label>
                <button type="submit" className="vq-btn-primary auth-submit-btn" disabled={verifyLoading}>
                  {verifyLoading ? 'Создаём аккаунт...' : 'Завершить регистрацию'}
                </button>
              </form>
            ) : (
              <form className="auth-form" onSubmit={handleRegister}>
                <div className="auth-two-col">
                  <label className="vq-field">
                    <span>Имя (отображаемое)</span>
                    <input
                      type="text"
                      className="vq-input"
                      value={regName}
                      onChange={(e) => setRegName(e.target.value)}
                      placeholder="Александр"
                      required
                    />
                  </label>
                  <label className="vq-field">
                    <span>Никнейм (@username)</span>
                    <input
                      type="text"
                      className="vq-input"
                      value={regUsername}
                      onChange={(e) => setRegUsername(e.target.value)}
                      placeholder="bishkek_rider"
                    />
                  </label>
                </div>

                <label className="vq-field">
                  <span>Email (нужен для кода подтверждения)</span>
                  <input
                    type="email"
                    className="vq-input"
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                    placeholder="you@example.com"
                    required
                  />
                </label>

                <label className="vq-field">
                  <span>Велосипед</span>
                  <select
                    className="vq-input"
                    value={regBikeModel}
                    onChange={(e) => setRegBikeModel(e.target.value)}
                  >
                    {bikeTypes.map((grp) => (
                      <optgroup key={grp.group} label={grp.group}>
                        {(grp.options || grp.items || []).map((bike) => (
                          <option key={bike} value={bike}>{bike}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>

                <label className="vq-field">
                  <span>Пароль</span>
                  <div className="pw-input-wrap">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      className="vq-input"
                      value={regPassword}
                      onChange={(e) => setRegPassword(e.target.value)}
                      placeholder="Минимум 8 символов латиницей"
                      required
                    />
                    <button
                      type="button"
                      className="pw-eye-btn"
                      onClick={() => setShowPassword((p) => !p)}
                      aria-label="Показать или скрыть пароль"
                    >
                      {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                    </button>
                  </div>
                </label>

                <PasswordChecklist password={regPassword} />

                <button type="submit" className="vq-btn-primary auth-submit-btn" disabled={verifyLoading}>
                  {verifyLoading ? 'Отправляем код...' : 'Получить код подтверждения'}
                </button>
              </form>
            )
          )}

          {authMode === 'reset' && (
            <div className="auth-reset-wrapper">
              <div className="auth-reset-header">
                <h3>Восстановление пароля</h3>
                <button
                  type="button"
                  className="auth-link-btn"
                  onClick={() => {
                    setAuthMode('login')
                    setResetStep(1)
                    setAuthError('')
                    setAuthSuccess('')
                  }}
                >
                  Вернуться ко входу
                </button>
              </div>
              {resetStep === 1 ? (
                <form className="auth-form" onSubmit={handleSendResetCode}>
                  <label className="vq-field">
                    <span>Email вашего аккаунта</span>
                    <input
                      type="email"
                      className="vq-input"
                      value={resetEmail}
                      onChange={(e) => setResetEmail(e.target.value)}
                      placeholder="you@example.com"
                      required
                    />
                  </label>
                  <button type="submit" className="vq-btn-primary auth-submit-btn" disabled={resetLoading}>
                    {resetLoading ? 'Отправляем...' : 'Отправить код восстановления'}
                  </button>
                </form>
              ) : (
                <form className="auth-form" onSubmit={handleConfirmPasswordReset}>
                  <label className="vq-field">
                    <span>Код из письма</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      className="vq-input code-input"
                      value={resetCode}
                      onChange={(e) => setResetCode(e.target.value.replace(/\D/g, ''))}
                      placeholder="000000"
                      required
                    />
                  </label>
                  <label className="vq-field">
                    <span>Новый пароль</span>
                    <div className="pw-input-wrap">
                      <input
                        type={showResetPassword ? 'text' : 'password'}
                        className="vq-input"
                        value={resetNewPassword}
                        onChange={(e) => setResetNewPassword(e.target.value)}
                        required
                      />
                      <button
                        type="button"
                        className="pw-eye-btn"
                        onClick={() => setShowResetPassword((p) => !p)}
                        aria-label="Показать пароль"
                      >
                        {showResetPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                      </button>
                    </div>
                  </label>
                  <label className="vq-field">
                    <span>Повторите новый пароль</span>
                    <input
                      type="password"
                      className="vq-input"
                      value={resetRepeatPassword}
                      onChange={(e) => setResetRepeatPassword(e.target.value)}
                      required
                    />
                  </label>
                  <PasswordChecklist password={resetNewPassword} />
                  <button type="submit" className="vq-btn-primary auth-submit-btn" disabled={resetLoading}>
                    {resetLoading ? 'Сохраняем...' : 'Сменить пароль'}
                  </button>
                </form>
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="vq-card profile-hero-card">
            <div className="profile-header-row">
              <div className="profile-identity">
                <div className="profile-avatar-lg">
                  {currentUser.name?.slice(0, 1).toUpperCase() || 'V'}
                </div>
                <div>
                  <h2>{currentUser.name}</h2>
                  <p className="muted-caption">
                    @{currentUser.username || currentUser.name} · {currentUser.email}
                  </p>
                  <span className="bike-pill">
                    <Bike size={14} /> {currentUser.bikeModel || 'Горный MTB'}
                  </span>
                </div>
              </div>
              <div className="profile-header-actions">
                <button type="button" className="vq-btn-secondary" onClick={onToggleTheme}>
                  {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
                  <span>{theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}</span>
                </button>
                <button type="button" className="vq-btn-ghost danger-text" onClick={onLogout}>
                  <LogOut size={16} />
                  <span>Выйти</span>
                </button>
              </div>
            </div>

            <div className="profile-stats-grid">
              <div className="profile-stat-box">
                <Navigation size={18} />
                <div>
                  <span>Общая дистанция</span>
                  <strong>{Number(serverStats?.total_distance || 0).toFixed(2)} км</strong>
                </div>
              </div>
              <div className="profile-stat-box">
                <Award size={18} />
                <div>
                  <span>Всего заездов</span>
                  <strong>{Number(serverStats?.total_rides || 0)}</strong>
                </div>
              </div>
              <div className="profile-stat-box">
                <Timer size={18} />
                <div>
                  <span>Время в седле</span>
                  <strong>{formatRideTime((Number(serverStats?.total_minutes) || 0) * 60)}</strong>
                </div>
              </div>
              <div className="profile-stat-box">
                <Bike size={18} />
                <div>
                  <span>Макс. скорость</span>
                  <strong>{Number(serverStats?.max_speed || 0).toFixed(1)} км/ч</strong>
                </div>
              </div>
            </div>

            <div className="profile-edit-form">
              <div className="auth-two-col">
                <label className="vq-field">
                  <span>Отображаемое имя</span>
                  <input
                    type="text"
                    className="vq-input"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                  />
                </label>
                <label className="vq-field">
                  <span>Модель велосипеда</span>
                  <select
                    className="vq-input"
                    value={editBikeModel}
                    onChange={(e) => setEditBikeModel(e.target.value)}
                  >
                    {bikeTypes.map((grp) => (
                      <optgroup key={grp.group} label={grp.group}>
                        {(grp.options || grp.items || []).map((bike) => (
                          <option key={bike} value={bike}>{bike}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
              </div>
              <div className="profile-edit-actions">
                <button type="button" className="vq-btn-primary" onClick={saveUsername}>
                  Сохранить профиль
                </button>
                {profileSavedMsg && <span className="status-ok-msg">{profileSavedMsg}</span>}
                {profileError && <span className="status-err-msg">{profileError}</span>}
              </div>
            </div>
          </div>

          <FriendsChatSection
            currentUser={{ ...currentUser, ...serverStats }}
            activeRouteMeta={activeRouteMeta}
            onSearchRouteFromChat={onSearchRouteFromChat}
          />

          <div className="profile-bottom-grid">
            <section className="vq-card">
              <div className="tab-title-group">
                <Smartphone size={20} className="accent-icon" />
                <div>
                  <h3>Доверенные устройства (2FA)</h3>
                  <p className="muted-caption">Браузеры, которым разрешён вход без повторного кода</p>
                </div>
              </div>
              {trustedDevices.length === 0 ? (
                <p className="muted-caption" style={{ marginTop: 12 }}>Пока нет доверенных устройств.</p>
              ) : (
                <div className="devices-list">
                  {trustedDevices.map((dev) => (
                    <div key={dev.id} className="device-row">
                      <div>
                        <strong>{dev.device_name || 'Браузер'}</strong>
                        <span className="muted-caption">
                          {dev.last_used_at ? new Date(dev.last_used_at).toLocaleString('ru-RU') : ''}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="vq-btn-ghost danger-text"
                        onClick={() => onRevokeDevice(dev.id)}
                        title="Отозвать доступ"
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="vq-card">
              <div className="tab-title-group">
                <ShieldCheck size={20} className="accent-icon" />
                <div>
                  <h3>Резервная копия данных</h3>
                  <p className="muted-caption">Экспорт и восстановление ваших маршрутов в JSON</p>
                </div>
              </div>
              {backupNotice.text && (
                <div className={`vq-alert ${backupNotice.type === 'error' ? 'error' : 'success'}`} style={{ marginTop: 12 }}>
                  <span>{backupNotice.text}</span>
                </div>
              )}
              <div className="backup-btn-row">
                <button type="button" className="vq-btn-secondary" onClick={handleExportBackup}>
                  <Download size={16} />
                  <span>Скачать JSON</span>
                </button>
                <button type="button" className="vq-btn-secondary" onClick={() => importInputRef.current?.click()}>
                  <Upload size={16} />
                  <span>Импорт JSON</span>
                </button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json,.json"
                  style={{ display: 'none' }}
                  onChange={handleImportFile}
                />
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  )
}
