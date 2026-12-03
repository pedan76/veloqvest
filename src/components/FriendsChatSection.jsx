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
  AlertTriangle,
  Check,
  X,
  RotateCcw
} from 'lucide-react'
import {
  apiGetFriendsData,
  apiRequestFriend,
  apiAcceptFriendRequest,
  apiRejectFriendRequest,
  apiCancelFriendRequest,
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
  const [incomingRequests, setIncomingRequests] = useState([])
  const [outgoingRequests, setOutgoingRequests] = useState([])
  const [loadingFriends, setLoadingFriends] = useState(false)
  const [friendNickname, setFriendNickname] = useState('')
  const [addingFriend, setAddingFriend] = useState(false)
  const [friendNotice, setFriendNotice] = useState({ type: '', text: '' })

  const [selectedFriend, setSelectedFriend] = useState(null)
  const [messages, setMessages] = useState([])
  const [failedMessages, setFailedMessages] = useState([])
  const [hasMore, setHasMore] = useState(false)
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [messageText, setMessageText] = useState('')
  const [sending, setSending] = useState(false)
  const [confirmRemoveId, setConfirmRemoveId] = useState(null)

  const chatEndRef = useRef(null)
  const shouldScrollBottomRef = useRef(false)
  const activeFriendIdRef = useRef(selectedFriend?.id || null)
  activeFriendIdRef.current = selectedFriend?.id || null
  const activeUserIdRef = useRef(currentUser?.id || null)
  activeUserIdRef.current = currentUser?.id || null

  async function refreshFriends(silent = false) {
    const reqUserId = currentUser?.id
    if (!reqUserId) return
    if (!silent) setLoadingFriends(true)
    try {
      const data = await apiGetFriendsData()
      if (activeUserIdRef.current !== reqUserId) return
      setFriends(data.friends || [])
      setIncomingRequests(data.incomingRequests || [])
      setOutgoingRequests(data.outgoingRequests || [])
    } catch (err) {
      if (activeUserIdRef.current !== reqUserId) return
      if (!silent) {
        setFriendNotice({ type: 'error', text: err.message || 'Не удалось загрузить друзей' })
      }
    } finally {
      if (activeUserIdRef.current === reqUserId && !silent) setLoadingFriends(false)
    }
  }

  useEffect(() => {
    refreshFriends()
  }, [currentUser?.id])

  async function loadThread(friend, { silent = false } = {}) {
    if (!friend?.id) return
    const targetFriendId = friend.id
    if (!silent) setLoadingMessages(true)
    try {
      const res = await apiGetMessages(targetFriendId, { limit: 50 })
      if (activeFriendIdRef.current !== targetFriendId) return
      setMessages(res.messages || [])
      setHasMore(Boolean(res.hasMore))
      if (!silent) {
        shouldScrollBottomRef.current = true
      }
    } catch (err) {
      if (activeFriendIdRef.current !== targetFriendId) return
      if (!silent) {
        setFriendNotice({ type: 'error', text: err.message || 'Не удалось загрузить сообщения' })
      }
    } finally {
      if (activeFriendIdRef.current === targetFriendId && !silent) setLoadingMessages(false)
    }
  }

  useEffect(() => {
    if (!selectedFriend) return
    loadThread(selectedFriend)
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) {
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
  }, [messages, failedMessages])

  async function handleLoadOlder() {
    if (!selectedFriend || loadingOlder || messages.length === 0) return
    const targetFriendId = selectedFriend.id
    setLoadingOlder(true)
    try {
      const oldest = messages[0]?.createdAt || ''
      const res = await apiGetMessages(targetFriendId, { limit: 50, before: oldest })
      if (activeFriendIdRef.current !== targetFriendId) return
      if (res.messages?.length) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id))
          const older = res.messages.filter((m) => !seen.has(m.id))
          return [...older, ...prev]
        })
      }
      setHasMore(Boolean(res.hasMore))
    } catch (err) {
      if (activeFriendIdRef.current !== targetFriendId) return
      setFriendNotice({ type: 'error', text: err.message || 'Ошибка подгрузки истории' })
    } finally {
      if (activeFriendIdRef.current === targetFriendId) setLoadingOlder(false)
    }
  }

  async function handleRequestFriend(e) {
    e.preventDefault()
    const nick = friendNickname.trim()
    if (!nick || addingFriend) return
    setAddingFriend(true)
    setFriendNotice({ type: '', text: '' })
    try {
      const res = await apiRequestFriend(nick)
      setFriendNickname('')
      await refreshFriends(true)
      if (res.status === 'accepted' && res.friend) {
        setFriendNotice({ type: 'ok', text: `${res.friend.name} и вы теперь в друзьях!` })
      } else if (res.request) {
        setFriendNotice({ type: 'ok', text: `Запрос в друзья отправлен пользователю ${res.request.name}` })
      }
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Не удалось отправить запрос' })
    } finally {
      setAddingFriend(false)
    }
  }

  async function handleAcceptRequest(friendId) {
    setFriendNotice({ type: '', text: '' })
    try {
      const res = await apiAcceptFriendRequest(friendId)
      await refreshFriends(true)
      setFriendNotice({ type: 'ok', text: `${res.friend?.name || 'Пользователь'} добавлен(а) в друзья` })
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Ошибка принятия заявки' })
    }
  }

  async function handleRejectRequest(friendId) {
    try {
      await apiRejectFriendRequest(friendId)
      await refreshFriends(true)
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Ошибка отклонения заявки' })
    }
  }

  async function handleCancelOutgoing(targetId) {
    try {
      await apiCancelFriendRequest(targetId)
      await refreshFriends(true)
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Не удалось отменить запрос' })
    }
  }

  async function handleRemoveFriend(friendId) {
    try {
      await apiRemoveFriend(friendId)
      setFriends((prev) => prev.filter((f) => f.id !== friendId))
      if (selectedFriend?.id === friendId) {
        setSelectedFriend(null)
        setMessages([])
        setFailedMessages([])
      }
      setConfirmRemoveId(null)
    } catch (err) {
      setFriendNotice({ type: 'error', text: err.message || 'Ошибка удаления из друзей' })
    }
  }

  async function dispatchMessage({ receiverId, text, type, payload, clientMessageId }) {
    setSending(true)
    try {
      const savedMsg = await apiSendMessage({ receiverId, text, type, payload, clientMessageId })
      setFailedMessages((prev) => prev.filter((m) => m.clientMessageId !== clientMessageId))
      shouldScrollBottomRef.current = true
      setMessages((prev) => {
        if (prev.some((m) => m.id === savedMsg.id || (m.clientMessageId && m.clientMessageId === savedMsg.clientMessageId))) {
          return prev
        }
        return [...prev, savedMsg]
      })
      return true
    } catch (err) {
      setFailedMessages((prev) => {
        if (prev.some((m) => m.clientMessageId === clientMessageId)) {
          return prev.map((m) => m.clientMessageId === clientMessageId ? { ...m, error: err.message || 'Ошибка сети' } : m)
        }
        return [
          ...prev,
          {
            clientMessageId,
            receiverId,
            text,
            type,
            payload,
            error: err.message || 'Нет соединения'
          }
        ]
      })
      return false
    } finally {
      setSending(false)
    }
  }

  async function handleSendText(e) {
    e.preventDefault()
    const clean = messageText.trim()
    if (!selectedFriend || !clean || sending) return
    const clientMessageId = `cmsg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    setMessageText('')
    await dispatchMessage({
      receiverId: selectedFriend.id,
      text: clean,
      type: 'text',
      payload: null,
      clientMessageId
    })
  }

  async function handleShareRoute() {
    if (!selectedFriend || !activeRouteMeta || sending) return
    const clientMessageId = `cmsg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    await dispatchMessage({
      receiverId: selectedFriend.id,
      text: `Маршрут: ${activeRouteMeta.startPoint} → ${activeRouteMeta.finishPoint}`,
      type: 'route',
      payload: activeRouteMeta,
      clientMessageId
    })
  }

  async function handleShareStats() {
    if (!selectedFriend || !currentUser || sending) return
    const clientMessageId = `cmsg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const payload = {
      total_distance: Number(currentUser.total_distance) || 0,
      total_rides: Number(currentUser.total_rides) || 0,
      total_minutes: Number(currentUser.total_minutes) || 0,
      max_speed: Number(currentUser.max_speed) || 0
    }
    await dispatchMessage({
      receiverId: selectedFriend.id,
      text: `Моя статистика VeloQuest: ${payload.total_distance} км за ${payload.total_rides} поездок`,
      type: 'stats',
      payload,
      clientMessageId
    })
  }

  const threadFailed = selectedFriend
    ? failedMessages.filter((m) => m.receiverId === selectedFriend.id)
    : []

  return (
    <section className="vq-card social-section" aria-label="Друзья и сообщения">
      <div className="social-header">
        <div className="social-title-wrap">
          <Users size={20} className="social-icon-accent" />
          <div>
            <h3>Друзья и велочат</h3>
            <p className="social-subtitle">Добавляйте райдеров по подтверждению заявки и делитесь маршрутами</p>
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

      <form className="social-add-form" onSubmit={handleRequestFriend}>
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
          <span>{addingFriend ? 'Отправка...' : 'Отправить заявку'}</span>
        </button>
      </form>

      {incomingRequests.length > 0 && !selectedFriend && (
        <div className="friend-requests-block">
          <h4 className="requests-subtitle">Входящие заявки ({incomingRequests.length})</h4>
          {incomingRequests.map((reqUser) => (
            <div key={`in-${reqUser.id}`} className="friend-row-card request-card">
              <div className="friend-row-main">
                <div className="social-avatar">{reqUser.name?.slice(0, 1).toUpperCase() || 'V'}</div>
                <div className="friend-row-info">
                  <strong>{reqUser.name}</strong>
                  <span className="friend-row-meta">@{reqUser.username} · {reqUser.bikeModel || 'Велосипед'}</span>
                </div>
              </div>
              <div className="friend-row-actions">
                <button
                  type="button"
                  className="vq-btn-primary"
                  onClick={() => handleAcceptRequest(reqUser.id)}
                >
                  <Check size={14} />
                  <span>Принять</span>
                </button>
                <button
                  type="button"
                  className="vq-btn-ghost danger-text"
                  onClick={() => handleRejectRequest(reqUser.id)}
                  aria-label="Отклонить заявку"
                >
                  <X size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {outgoingRequests.length > 0 && !selectedFriend && (
        <div className="friend-requests-block">
          <h4 className="requests-subtitle">Исходящие заявки ({outgoingRequests.length})</h4>
          {outgoingRequests.map((outUser) => (
            <div key={`out-${outUser.id}`} className="friend-row-card request-card">
              <div className="friend-row-main">
                <div className="social-avatar">{outUser.name?.slice(0, 1).toUpperCase() || 'V'}</div>
                <div className="friend-row-info">
                  <strong>{outUser.name}</strong>
                  <span className="friend-row-meta">@{outUser.username} · Ожидает ответа</span>
                </div>
              </div>
              <button
                type="button"
                className="vq-btn-secondary"
                onClick={() => handleCancelOutgoing(outUser.id)}
              >
                Отменить
              </button>
            </div>
          ))}
        </div>
      )}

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
            ) : messages.length === 0 && threadFailed.length === 0 ? (
              <div className="chat-empty-state">
                <MessageCircle size={26} />
                <span>Напишите первое сообщение или отправьте маршрут</span>
              </div>
            ) : (
              <>
                {messages.map((msg) => {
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
                })}

                {threadFailed.map((fMsg) => (
                  <div key={fMsg.clientMessageId} className="chat-bubble-row mine">
                    <div className="chat-bubble mine failed">
                      <p className="chat-msg-text">{fMsg.text}</p>
                      <div className="chat-failed-footer">
                        <span>Не отправлено ({fMsg.error})</span>
                        <button
                          type="button"
                          className="chat-retry-btn"
                          onClick={() => dispatchMessage(fMsg)}
                          disabled={sending}
                        >
                          <RotateCcw size={12} /> Повторить
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </>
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
              <span>У вас пока нет подтверждённых друзей. Отправьте заявку по нику выше!</span>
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
