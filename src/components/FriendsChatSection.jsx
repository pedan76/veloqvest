import { useEffect, useRef, useState } from 'react'
import {
  Users,
  UserPlus,
  Send,
  Share2,
  Award,
  Trash2,
  MessageCircle,
  ArrowLeft,
  Loader2,
  MapPin,
  RefreshCw,
  CheckCircle2,
  AlertTriangle
} from 'lucide-react'
import {
  apiGetFriends,
  apiAddFriend,
  apiRemoveFriend,
  apiGetMessages,
  apiSendMessage
} from '../api.js'

function formatMsgTime(iso) {
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

export function FriendsChatSection({ currentUser, activeRouteMeta = null, onSearchRouteFromChat = null }) {
  const [friends, setFriends] = useState([])
  const [loadingFriends, setLoadingFriends] = useState(false)
  const [friendNickname, setFriendNickname] = useState('')
  const [addingFriend, setAddingFriend] = useState(false)
  const [friendNotice, setFriendNotice] = useState({ type: '', text: '' })

  const [selectedFriend, setSelectedFriend] = useState(null)
  const [messages, setMessages] = useState([])
  const [hasMore, setHasMore] = useState(false)
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [messageText, setMessageText] = useState('')
  const [sending, setSending] = useState(false)
  const [confirmRemoveId, setConfirmRemoveId] = useState(null)

  const chatEndRef = useRef(null)
  const shouldScrollBottomRef = useRef(false)

  async function refreshFriends(silent = false) {
    if (!currentUser) return
    if (!silent) setLoadingFriends(true)
    try {
      const list = await apiGetFriends()
      setFriends(list)
    } catch (err) {
      if (!silent) {
        setFriendNotice({ type: 'error', text: err.message || 'Не удалось загрузить друзей' })
      }
    } finally {
      if (!silent) setLoadingFriends(false)
    }
  }

  useEffect(() => {
    refreshFriends()
  }, [currentUser?.id])

  async function loadThread(friend, { silent = false } = {}) {
    if (!friend) return
    if (!silent) setLoadingMessages(true)
    try {
      const res = await apiGetMessages(friend.id, { limit: 50 })
      setMessages(res.messages || [])
      setHasMore(Boolean(res.hasMore))
      if (!silent) {
        shouldScrollBottomRef.current = true
      }
    } catch (err) {
      if (!silent) {
        setFriendNotice({ type: 'error', text: err.message || 'Не удалось загрузить сообщения' })
      }
    } finally {
      if (!silent) setLoadingMessages(false)
    }
  }

  useEffect(() => {
    if (!selectedFriend) return
    loadThread(selectedFriend)
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        loadThread(selectedFriend, { silent: true })
      }
    }, 6500)
    return () => clearInterval(timer)
  }, [selectedFriend?.id])

  useEffect(() => {
    if (shouldScrollBottomRef.current) {
      shouldScrollBottomRef.current = false
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
  }, [messages])

  async function handleLoadOlder() {
    if (!selectedFriend || loadingOlder || messages.length === 0) return
    setLoadingOlder(true)
    try {
      const oldest = messages[0]?.createdAt || ''
      const res = await apiGetMessages(selectedFriend.id, { limit: 50, before: oldest })
      if (res.messages?.length) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id))
          const older = res.messages.filter((m) => !seen.has(m.id))
          return [...older, ...prev]
        })
      }
      setHasMore(Boolean(res.hasMore))
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Ошибка подгрузки истории' })
    } finally {
      setLoadingOlder(false)
    }
  }

  async function handleAddFriend(e) {
    e.preventDefault()
    const nick = friendNickname.trim()
    if (!nick || addingFriend) return
    setAddingFriend(true)
    setFriendNotice({ type: '', text: '' })
    try {
      const added = await apiAddFriend(nick)
      setFriendNickname('')
      setFriends((prev) => {
        if (prev.some((f) => f.id === added.id)) return prev
        return [added, ...prev]
      })
      setFriendNotice({ type: 'ok', text: `${added.name} добавлен(а) в друзья` })
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Пользователь не найден' })
    } finally {
      setAddingFriend(false)
    }
  }

  async function handleRemoveFriend(friendId) {
    try {
      await apiRemoveFriend(friendId)
      setFriends((prev) => prev.filter((f) => f.id !== friendId))
      if (selectedFriend?.id === friendId) {
        setSelectedFriend(null)
        setMessages([])
      }
      setConfirmRemoveId(null)
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Ошибка удаления из друзей' })
    }
  }

  async function handleSendText(e) {
    e.preventDefault()
    const clean = messageText.trim()
    if (!selectedFriend || !clean || sending) return
    setSending(true)
    try {
      const msg = await apiSendMessage({
        receiverId: selectedFriend.id,
        text: clean,
        type: 'text'
      })
      setMessageText('')
      shouldScrollBottomRef.current = true
      setMessages((prev) => [...prev, msg])
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Не удалось отправить сообщение' })
    } finally {
      setSending(false)
    }
  }

  async function handleShareRoute() {
    if (!selectedFriend || !activeRouteMeta || sending) return
    setSending(true)
    try {
      const msg = await apiSendMessage({
        receiverId: selectedFriend.id,
        text: `Маршрут: ${activeRouteMeta.startPoint} → ${activeRouteMeta.finishPoint}`,
        type: 'route',
        payload: activeRouteMeta
      })
      shouldScrollBottomRef.current = true
      setMessages((prev) => [...prev, msg])
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Не удалось отправить маршрут' })
    } finally {
      setSending(false)
    }
  }

  async function handleShareStats() {
    if (!selectedFriend || !currentUser || sending) return
    setSending(true)
    try {
      const payload = {
        total_distance: Number(currentUser.total_distance) || 0,
        total_rides: Number(currentUser.total_rides) || 0,
        total_minutes: Number(currentUser.total_minutes) || 0,
        max_speed: Number(currentUser.max_speed) || 0
      }
      const msg = await apiSendMessage({
        receiverId: selectedFriend.id,
        text: `Моя статистика VeloQuest: ${payload.total_distance} км за ${payload.total_rides} поездок`,
        type: 'stats',
        payload
      })
      shouldScrollBottomRef.current = true
      setMessages((prev) => [...prev, msg])
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Не удалось отправить статистику' })
    } finally {
      setSending(false)
    }
  }

  return (
    <section className="vq-card social-section" aria-label="Друзья и сообщения">
      <div className="social-header">
        <div className="social-title-wrap">
          <Users size={20} className="social-icon-accent" />
          <div>
            <h3>Друзья и велочат</h3>
            <p className="social-subtitle">Общайтесь и делитесь безопасными маршрутами</p>
          </div>
        </div>
        <button
          type="button"
          className="vq-btn-ghost social-refresh-btn"
          onClick={() => refreshFriends()}
          title="Обновить список друзей"
          aria-label="Обновить список друзей"
        >
          <RefreshCw size={15} className={loadingFriends ? 'spin' : ''} />
        </button>
      </div>

      {friendNotice.text && (
        <div className={`social-alert ${friendNotice.type === 'error' ? 'error' : 'success'}`}>
          {friendNotice.type === 'error' ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
          <span>{friendNotice.text}</span>
        </div>
      )}

      <form className="social-add-form" onSubmit={handleAddFriend}>
        <input
          type="text"
          className="vq-input"
          value={friendNickname}
          onChange={(e) => setFriendNickname(e.target.value)}
          placeholder="Никнейм или имя райдера..."
          aria-label="Никнейм друга"
        />
        <button type="submit" className="vq-btn-primary" disabled={addingFriend || !friendNickname.trim()}>
          <UserPlus size={16} />
          <span>{addingFriend ? 'Поиск...' : 'Добавить'}</span>
        </button>
      </form>

      {selectedFriend ? (
        <div className="chat-thread-shell">
          <div className="chat-thread-header">
            <button
              type="button"
              className="vq-btn-ghost chat-back-btn"
              onClick={() => setSelectedFriend(null)}
              aria-label="Назад к списку друзей"
            >
              <ArrowLeft size={17} />
            </button>
            <div className="chat-peer-info">
              <div className="social-avatar">{selectedFriend.name?.slice(0, 1).toUpperCase() || 'V'}</div>
              <div>
                <strong>{selectedFriend.name}</strong>
                <span className="chat-peer-sub">
                  @{selectedFriend.username} · {selectedFriend.bikeModel || 'Велосипед'}
                </span>
              </div>
            </div>
          </div>

          <div className="chat-messages-box">
            {hasMore && (
              <div className="chat-load-more-wrap">
                <button
                  type="button"
                  className="vq-btn-secondary chat-load-more-btn"
                  onClick={handleLoadOlder}
                  disabled={loadingOlder}
                >
                  {loadingOlder ? 'Загрузка...' : 'Загрузить предыдущие сообщения'}
                </button>
              </div>
            )}

            {loadingMessages ? (
              <div className="chat-empty-state">
                <Loader2 size={22} className="spin" />
                <span>Загружаем переписку...</span>
              </div>
            ) : messages.length === 0 ? (
              <div className="chat-empty-state">
                <MessageCircle size={26} />
                <span>Напишите первое сообщение или отправьте маршрут</span>
              </div>
            ) : (
              messages.map((msg) => {
                const isMine = msg.senderId === currentUser.id
                return (
                  <div key={msg.id} className={`chat-bubble-row ${isMine ? 'mine' : 'theirs'}`}>
                    <div className={`chat-bubble ${isMine ? 'mine' : 'theirs'}`}>
                      {msg.type === 'route' && msg.payload ? (
                        <div className="chat-rich-card">
                          <div className="chat-rich-title">
                            <MapPin size={14} />
                            <span>Маршрут VeloQuest</span>
                          </div>
                          <div className="chat-rich-body">
                            <strong>{msg.payload.startPoint} → {msg.payload.finishPoint}</strong>
                            <span>{msg.payload.distance} км · ~{msg.payload.time} мин</span>
                          </div>
                          {onSearchRouteFromChat && msg.payload.finishPoint && (
                            <button
                              type="button"
                              className="chat-rich-action"
                              onClick={() => onSearchRouteFromChat(msg.payload)}
                            >
                              Найти на карте
                            </button>
                          )}
                        </div>
                      ) : msg.type === 'stats' && msg.payload ? (
                        <div className="chat-rich-card">
                          <div className="chat-rich-title">
                            <Award size={14} />
                            <span>Статистика заездов</span>
                          </div>
                          <div className="chat-rich-stats">
                            <span>Дистанция: <b>{msg.payload.total_distance} км</b></span>
                            <span>Поездок: <b>{msg.payload.total_rides}</b></span>
                            <span>Макс: <b>{msg.payload.max_speed} км/ч</b></span>
                          </div>
                        </div>
                      ) : (
                        <p className="chat-msg-text">{msg.text}</p>
                      )}
                      <span className="chat-msg-time">{formatMsgTime(msg.createdAt)}</span>
                    </div>
                  </div>
                )
              })
            )}
            <div ref={chatEndRef} />
          </div>

          <div className="chat-share-bar">
            {activeRouteMeta && (
              <button type="button" className="chat-share-chip" onClick={handleShareRoute} disabled={sending}>
                <Share2 size={13} />
                <span>Поделиться маршрутом</span>
              </button>
            )}
            <button type="button" className="chat-share-chip" onClick={handleShareStats} disabled={sending}>
              <Award size={13} />
              <span>Отправить статистику</span>
            </button>
          </div>

          <form className="chat-compose-form" onSubmit={handleSendText}>
            <input
              type="text"
              className="vq-input"
              value={messageText}
              onChange={(e) => setMessageText(e.target.value)}
              placeholder={`Написать ${selectedFriend.name}...`}
              aria-label="Текст сообщения"
            />
            <button type="submit" className="vq-btn-primary chat-send-btn" disabled={sending || !messageText.trim()}>
              <Send size={16} />
            </button>
          </form>
        </div>
      ) : (
        <div className="friends-list-wrap">
          {loadingFriends ? (
            <div className="chat-empty-state">
              <Loader2 size={20} className="spin" />
              <span>Загрузка друзей...</span>
            </div>
          ) : friends.length === 0 ? (
            <div className="chat-empty-state">
              <Users size={24} />
              <span>У вас пока нет добавленных друзей. Найдите райдера по нику выше!</span>
            </div>
          ) : (
            friends.map((friend) => (
              <div key={friend.id} className="friend-row-card">
                <div className="friend-row-main">
                  <div className="social-avatar">{friend.name?.slice(0, 1).toUpperCase() || 'V'}</div>
                  <div className="friend-row-info">
                    <strong>{friend.name}</strong>
                    <span className="friend-row-meta">
                      @{friend.username} · {friend.bikeModel || 'Велосипед'} · {friend.total_distance || 0} км
                    </span>
                  </div>
                </div>
                <div className="friend-row-actions">
                  <button
                    type="button"
                    className="vq-btn-primary friend-chat-btn"
                    onClick={() => setSelectedFriend(friend)}
                  >
                    <MessageCircle size={15} />
                    <span>Чат</span>
                  </button>
                  {confirmRemoveId === friend.id ? (
                    <button
                      type="button"
                      className="vq-btn-danger friend-del-btn"
                      onClick={() => handleRemoveFriend(friend.id)}
                      title="Подтвердить удаление"
                    >
                      Удалить?
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="vq-btn-ghost friend-del-btn"
                      onClick={() => setConfirmRemoveId(friend.id)}
                      title="Удалить из друзей"
                      aria-label={`Удалить ${friend.name} из друзей`}
                    >
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  )
}
