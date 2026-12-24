import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getToken, setToken, streamSse, type User } from './api';

// ---------------- types ----------------
interface ToolStep {
  id: string;
  name: string;
  args: Record<string, unknown>;
  ok?: boolean;
  summary?: string;
}
interface Guard {
  name: string;
  reason: string;
}
type Msg =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; tools: ToolStep[]; guards: Guard[]; preview?: any; order?: any; usage?: any; streaming?: boolean }
  | { kind: 'status'; text: string };

const STATUS_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const STATUS_LABEL: Record<string, string> = {
  PLACED: 'Order placed',
  ACCEPTED: 'Restaurant accepted',
  PREPARING: 'Being prepared',
  OUT_FOR_DELIVERY: 'Out for delivery 🛵',
  DELIVERED: 'Delivered ✅',
  CANCELLED: 'Cancelled',
};
const TOOL_ICON: Record<string, string> = {
  search_restaurants: '🔎',
  get_menu: '📋',
  add_to_cart: '➕',
  update_cart_item: '✏️',
  clear_cart: '🗑️',
  view_cart: '🛒',
  preview_order: '🧾',
  place_order: '✅',
  track_order: '📍',
  cancel_order: '✖️',
  get_profile: '👤',
  get_order_history: '🕘',
};

// ---------------- root ----------------
export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(Boolean(getToken()));

  useEffect(() => {
    if (!getToken()) return;
    api<{ user: User }>('/api/me')
      .then((r) => setUser(r.user))
      .catch(() => setToken(''))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="center muted">Loading…</div>;
  if (!user) return <AuthScreen onAuthed={setUser} />;
  return <Main user={user} setUser={setUser} />;
}

// ---------------- auth ----------------
function AuthScreen({ onAuthed }: { onAuthed: (u: User) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [meta, setMeta] = useState<{ cities: string[]; allergens: string[] }>({ cities: [], allergens: [] });
  const [form, setForm] = useState({ email: '', password: '', name: '', city: 'Bengaluru', address: '', diet: 'veg', allergens: [] as string[], budget: 500 });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api('/api/meta').then(setMeta).catch(() => {});
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const r = await api<{ token: string; user: User }>(mode === 'login' ? '/api/auth/login' : '/api/auth/signup', {
        body: mode === 'login' ? { email: form.email, password: form.password } : form,
      });
      setToken(r.token);
      onAuthed(r.user);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  const set = (k: string, v: unknown) => setForm((f) => ({ ...f, [k]: v }));

  return (
    <div className="auth">
      <div className="auth-hero">
        <div className="logo">🧞 Twiggy <b>Genie</b></div>
        <h1>Tell Genie what you're craving.</h1>
        <p>“Something spicy under ₹300 in 30 minutes, no peanuts, I'm vegetarian.” Genie finds it, builds the cart, and orders only after you say yes.</p>
        <ul>
          <li>🥗 Your diet and allergens are enforced on every dish</li>
          <li>🧾 You always see the cart before anything is ordered</li>
          <li>🛵 Live order tracking right in the chat</li>
          <li>🎙️ Talk to it — English, Hindi or Hinglish</li>
        </ul>
      </div>
      <form className="card auth-card" onSubmit={submit}>
        <div className="tabs">
          <button type="button" className={mode === 'signup' ? 'active' : ''} onClick={() => setMode('signup')}>Sign up</button>
          <button type="button" className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>Log in</button>
        </div>
        {mode === 'signup' && (
          <label>Name<input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="Your name" /></label>
        )}
        <label>Email<input type="email" required value={form.email} onChange={(e) => set('email', e.target.value)} /></label>
        <label>Password<input type="password" required minLength={8} value={form.password} onChange={(e) => set('password', e.target.value)} placeholder="At least 8 characters" /></label>
        {mode === 'signup' && (
          <ProfileFields form={form} set={set} meta={meta} />
        )}
        {err && <div className="error">{err}</div>}
        <button className="primary" disabled={busy}>{busy ? '…' : mode === 'login' ? 'Log in' : 'Create account'}</button>
      </form>
    </div>
  );
}

function ProfileFields({ form, set, meta }: { form: any; set: (k: string, v: unknown) => void; meta: { cities: string[]; allergens: string[] } }) {
  return (
    <>
      <div className="row">
        <label>City
          <select value={form.city} onChange={(e) => set('city', e.target.value)}>
            {(meta.cities.length ? meta.cities : [form.city]).map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label>Default budget (₹)<input type="number" min={50} value={form.budget} onChange={(e) => set('budget', Number(e.target.value))} /></label>
      </div>
      <label>Delivery address<input value={form.address} onChange={(e) => set('address', e.target.value)} placeholder="Flat, street, area" /></label>
      <label>Diet
        <select value={form.diet} onChange={(e) => set('diet', e.target.value)}>
          <option value="veg">Vegetarian</option>
          <option value="jain">Jain</option>
          <option value="eggetarian">Eggetarian</option>
          <option value="nonveg">Non-vegetarian</option>
        </select>
      </label>
      <fieldset>
        <legend>Allergens</legend>
        <div className="chips">
          {meta.allergens.map((a) => (
            <label key={a} className={`chip ${form.allergens.includes(a) ? 'on' : ''}`}>
              <input type="checkbox" checked={form.allergens.includes(a)} onChange={(e) => set('allergens', e.target.checked ? [...form.allergens, a] : form.allergens.filter((x: string) => x !== a))} />
              {a.replace('_', ' ')}
            </label>
          ))}
        </div>
      </fieldset>
    </>
  );
}

// ---------------- main ----------------
function Main({ user, setUser }: { user: User; setUser: (u: User | null) => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [convId, setConvId] = useState<string | null>(localStorage.getItem('twiggy_conv'));
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState<any>(null);
  const [orders, setOrders] = useState<any[]>([]);
  const [usual, setUsual] = useState<any>(null);
  const [showProfile, setShowProfile] = useState(false);
  const [speak, setSpeak] = useState(false);
  const [listening, setListening] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  const refreshCart = useCallback(() => api('/api/cart').then(setCart).catch(() => {}), []);
  const refreshOrders = useCallback(
    () =>
      api('/api/orders?limit=5')
        .then((r) => {
          setOrders(r.orders);
          setUsual(r.usual);
        })
        .catch(() => {}),
    [],
  );

  useEffect(() => {
    refreshCart();
    refreshOrders();
    if (convId)
      api(`/api/chat/${convId}`)
        .then((r) => setMsgs(r.messages.map((m: any) => (m.role === 'user' ? { kind: 'user', text: m.content } : { kind: 'assistant', text: m.content, tools: [], guards: [] }))))
        .catch(() => {
          localStorage.removeItem('twiggy_conv');
          setConvId(null);
        });
  }, []);

  // G3: live order updates pushed over SSE, mirrored into the chat.
  useEffect(() => {
    const ctrl = new AbortController();
    const seen = new Map<string, string>();
    const connect = () =>
      streamSse('/api/orders/stream', undefined, (type, o) => {
        if (type !== 'order') return;
        setOrders((prev) => [o, ...prev.filter((x) => x.order_id !== o.order_id)]);
        if (seen.get(o.order_id) !== o.status && o.status !== 'PLACED') {
          setMsgs((m) => [...m, { kind: 'status', text: `${o.restaurant.name} · ${o.order_id}: ${STATUS_LABEL[o.status] ?? o.status}` }]);
        }
        seen.set(o.order_id, o.status);
      }, ctrl.signal).catch(() => {
        if (!ctrl.signal.aborted) setTimeout(connect, 3000);
      });
    connect();
    return () => ctrl.abort();
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [msgs]);

  const send = async (text: string) => {
    if (!text.trim() || busy) return;
    setInput('');
    setBusy(true);
    setMsgs((m) => [...m, { kind: 'user', text }, { kind: 'assistant', text: '', tools: [], guards: [], streaming: true }]);
    const patch = (fn: (a: Extract<Msg, { kind: 'assistant' }>) => Extract<Msg, { kind: 'assistant' }>) =>
      setMsgs((m) => {
        const copy = [...m];
        const last = copy[copy.length - 1];
        if (last?.kind === 'assistant') copy[copy.length - 1] = fn(last);
        return copy;
      });
    let finalText = '';
    try {
      await streamSse('/api/chat', { message: text, conversation_id: convId }, (type, e) => {
        if (type === 'text') {
          finalText += e.delta;
          patch((a) => ({ ...a, text: a.text + e.delta }));
        } else if (type === 'text_reset') {
          finalText = e.text;
          patch((a) => ({ ...a, text: e.text }));
        } else if (type === 'tool_call') patch((a) => ({ ...a, tools: [...a.tools, { id: e.id, name: e.name, args: e.args }] }));
        else if (type === 'tool_result') patch((a) => ({ ...a, tools: a.tools.map((t) => (t.id === e.id ? { ...t, ok: e.ok, summary: e.summary } : t)) }));
        else if (type === 'guardrail') patch((a) => ({ ...a, guards: [...a.guards, { name: e.name, reason: e.reason }] }));
        else if (type === 'cart') setCart(e.cart);
        else if (type === 'preview') {
          patch((a) => ({ ...a, preview: e.preview }));
          refreshCart();
        } else if (type === 'order') {
          patch((a) => ({ ...a, order: e.order }));
          refreshCart();
          refreshOrders();
        } else if (type === 'done') {
          patch((a) => ({ ...a, usage: e.usage, streaming: false }));
          setConvId(e.conversation_id);
          localStorage.setItem('twiggy_conv', e.conversation_id);
        } else if (type === 'error') patch((a) => ({ ...a, text: a.text + `\n\n⚠️ ${e.message}`, streaming: false }));
      });
    } catch (err: any) {
      patch((a) => ({ ...a, text: `⚠️ ${err.message}`, streaming: false }));
    } finally {
      setBusy(false);
      if (speak && finalText) say(finalText);
    }
  };

  const say = (text: string) => {
    if (!('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text.replace(/[*_#•]/g, '').replace(/₹/g, 'rupees '));
    u.lang = 'en-IN';
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  };

  const listen = () => {
    const SR = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
    if (!SR) return alert('Voice input needs Chrome or Edge.');
    const rec = new SR();
    rec.lang = 'en-IN';
    rec.interimResults = true;
    setListening(true);
    setSpeak(true);
    let finalT = '';
    rec.onresult = (ev: any) => {
      let t = '';
      for (const r of ev.results) t += r[0].transcript;
      finalT = t;
      setInput(t);
    };
    rec.onend = () => {
      setListening(false);
      if (finalT) send(finalT);
    };
    rec.onerror = () => setListening(false);
    rec.start();
  };

  const newChat = () => {
    localStorage.removeItem('twiggy_conv');
    setConvId(null);
    setMsgs([]);
  };

  const logout = async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setToken('');
    localStorage.removeItem('twiggy_conv');
    setUser(null);
  };

  const changeQty = async (dish_id: string, quantity: number) => {
    try {
      setCart(await api(`/api/cart/items/${dish_id}`, { method: 'PATCH', body: { quantity } }));
    } catch (e: any) {
      alert(e.message);
    }
  };

  const hour = new Date().getHours();
  const suggestions = [
    usual ? `My usual from ${usual.restaurant_name}` : null,
    hour < 11 ? 'A light South Indian breakfast under ₹200' : hour < 16 ? 'Something spicy under ₹300 that arrives in 30 minutes' : 'Biryani for two under ₹800',
    'A dessert under ₹150',
    'Kuch healthy aur halka sa, 250 se kam',
  ].filter(Boolean) as string[];

  const active = orders.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status));

  return (
    <div className="app">
      <header>
        <div className="logo">🧞 Twiggy <b>Genie</b></div>
        <div className="profile-chips">
          <span className="chip">📍 {user.city}</span>
          <span className="chip">{user.diet === 'nonveg' ? '🍗' : user.diet === 'jain' ? '🌿' : user.diet === 'eggetarian' ? '🥚' : '🥦'} {user.diet}</span>
          {user.allergens.length > 0 && <span className="chip warn">🚫 {user.allergens.join(', ').replace(/_/g, ' ')}</span>}
          <span className="chip">💰 ₹{user.budget}</span>
        </div>
        <div className="header-actions">
          <button onClick={newChat}>New chat</button>
          <button onClick={() => setShowProfile(true)}>Profile</button>
          <button onClick={logout}>Log out</button>
        </div>
      </header>

      <main>
        <section className="chat">
          <div className="messages">
            {msgs.length === 0 && (
              <div className="empty">
                <div className="genie">🧞</div>
                <h2>Hi {user.name || 'there'}! What are you craving?</h2>
                <p className="muted">I'll find it, show you the cart, and order only after you say yes.</p>
                <div className="suggestions">
                  {suggestions.map((s) => (
                    <button key={s} onClick={() => send(s)}>{s}</button>
                  ))}
                </div>
              </div>
            )}
            {msgs.map((m, i) => (
              <MessageView key={i} m={m} onYes={() => send('yes')} busy={busy} />
            ))}
            <div ref={endRef} />
          </div>
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              send(input);
            }}
          >
            <button type="button" className={`icon ${listening ? 'rec' : ''}`} onClick={listen} title="Speak">🎙️</button>
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder={listening ? 'Listening…' : 'e.g. paneer biryani for two under ₹600'} disabled={busy} />
            <button type="button" className={`icon ${speak ? 'on' : ''}`} onClick={() => setSpeak((s) => !s)} title="Read replies aloud">{speak ? '🔊' : '🔈'}</button>
            <button className="primary" disabled={busy || !input.trim()}>Send</button>
          </form>
        </section>

        <aside>
          <div className="card">
            <h3>🛒 Cart {cart?.restaurant && <span className="muted small">· {cart.restaurant.name}</span>}</h3>
            {!cart?.items?.length ? (
              <p className="muted small">Empty. Ask Genie for something!</p>
            ) : (
              <>
                {cart.items.map((it: any) => (
                  <div className="cart-item" key={it.dish_id}>
                    <span className={`dot ${it.veg_type}`} />
                    <div className="grow">
                      <div>{it.name}</div>
                      <div className="muted small">₹{it.price} · {'🌶'.repeat(it.spice_level) || 'not spicy'}{it.allergens.length ? ` · ${it.allergens.join(', ')}` : ''}</div>
                    </div>
                    <div className="qty">
                      <button onClick={() => changeQty(it.dish_id, it.quantity - 1)}>−</button>
                      <span>{it.quantity}</span>
                      <button onClick={() => changeQty(it.dish_id, it.quantity + 1)}>+</button>
                    </div>
                  </div>
                ))}
                <div className="total"><span>Total</span><b>₹{cart.total}</b></div>
                {cart.eta_minutes && <div className="muted small">Arrives in ~{cart.eta_minutes} min</div>}
                {cart.warnings.map((w: any) => (
                  <div key={w.code + w.message} className="warning small">⚠️ {w.message}</div>
                ))}
                <p className="muted small">Say “yes” in chat after Genie shows the preview to place it.</p>
              </>
            )}
          </div>

          {active && <OrderTracker o={active} onCancel={async () => {
            try {
              await api(`/api/orders/${active.order_id}/cancel`, { method: 'POST', body: {} });
              refreshOrders();
            } catch (e: any) {
              alert(e.message);
            }
          }} />}

          <div className="card">
            <h3>🕘 Recent orders</h3>
            {usual && <p className="small">⭐ Your usual: <b>{usual.restaurant_name}</b> — {usual.favourite_dishes.map((d: any) => d.name).join(', ')}</p>}
            {orders.length === 0 && <p className="muted small">No orders yet.</p>}
            {orders.slice(0, 5).map((o) => (
              <div key={o.order_id} className="order-row small">
                <span>{o.restaurant.name}</span>
                <span className={`status ${o.status}`}>{STATUS_LABEL[o.status] ?? o.status}</span>
                <span>₹{o.total}</span>
              </div>
            ))}
          </div>
        </aside>
      </main>

      {showProfile && <ProfileModal user={user} onClose={() => setShowProfile(false)} onSaved={(u) => { setUser(u); setShowProfile(false); refreshCart(); }} />}
    </div>
  );
}

function OrderTracker({ o, onCancel }: { o: any; onCancel: () => void }) {
  const idx = STATUS_STEPS.indexOf(o.status);
  return (
    <div className="card tracker">
      <h3>🛵 Live order <span className="muted small">{o.order_id}</span></h3>
      <div className="small">{o.restaurant.name} · ₹{o.total}</div>
      <ol className="steps">
        {STATUS_STEPS.map((s, i) => (
          <li key={s} className={i < idx ? 'done' : i === idx ? 'current' : ''}>{STATUS_LABEL[s]}</li>
        ))}
      </ol>
      <div className="muted small">~{o.minutes_remaining} min to go</div>
      {o.cancellable && <button className="link" onClick={onCancel}>Cancel order</button>}
    </div>
  );
}

function MessageView({ m, onYes, busy }: { m: Msg; onYes: () => void; busy: boolean }) {
  const [open, setOpen] = useState(false);
  if (m.kind === 'user') return <div className="msg user"><div className="bubble">{m.text}</div></div>;
  if (m.kind === 'status') return <div className="msg status"><span>🔔 {m.text}</span></div>;
  return (
    <div className="msg assistant">
      <div className="avatar">🧞</div>
      <div className="grow">
        {(m.tools.length > 0 || m.guards.length > 0) && (
          <div className="trace">
            <button className="trace-toggle" onClick={() => setOpen((o) => !o)}>
              {open ? '▾' : '▸'} {m.tools.length} tool call{m.tools.length === 1 ? '' : 's'}
              {m.guards.length > 0 && <span className="guard-badge">🛡️ {m.guards.length} guardrail{m.guards.length === 1 ? '' : 's'}</span>}
              {m.usage && <span className="muted"> · {(m.usage.latency_ms / 1000).toFixed(1)}s</span>}
            </button>
            {(open || m.streaming) && (
              <ul>
                {m.tools.map((t) => (
                  <li key={t.id} className={t.ok === false ? 'fail' : ''}>
                    <span>{TOOL_ICON[t.name] ?? '🔧'} <code>{t.name}</code><span className="muted">({argsText(t.args)})</span></span>
                    <span className="muted">{t.summary ?? '…'}</span>
                  </li>
                ))}
                {m.guards.map((g, i) => (
                  <li key={i} className="guard">🛡️ <b>{g.name}</b> <span className="muted">{g.reason}</span></li>
                ))}
              </ul>
            )}
          </div>
        )}
        {m.text && <div className="bubble"><Markdown text={m.text} /></div>}
        {m.streaming && !m.text && <div className="bubble typing"><span /><span /><span /></div>}
        {m.preview && !m.order && (
          <div className="preview card">
            <div className="small muted">Order preview · not placed yet</div>
            <b>{m.preview.restaurant.name}</b>
            {m.preview.items.map((i: any) => (
              <div key={i.dish_id} className="line"><span>{i.name} × {i.quantity}</span><span>₹{i.line_total}</span></div>
            ))}
            <div className="line total"><span>Total · ETA ~{m.preview.eta_minutes} min</span><b>₹{m.preview.total}</b></div>
            {m.preview.required_acknowledgements?.length > 0 && <div className="warning small">⚠️ Needs extra confirmation: {m.preview.required_acknowledgements.join(', ')}</div>}
            <button className="primary" onClick={onYes} disabled={busy}>Yes, place it</button>
          </div>
        )}
        {m.order && (
          <div className="preview card ok">
            <b>✅ Order {m.order.order_id} placed</b>
            <div className="small">{m.order.restaurant.name} · ₹{m.order.total} · ~{m.order.eta_minutes} min</div>
          </div>
        )}
      </div>
    </div>
  );
}

function argsText(a: Record<string, unknown>) {
  return Object.entries(a)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(', ');
}

/** Minimal, safe markdown: **bold** and line breaks. No HTML injection. */
function Markdown({ text }: { text: string }) {
  return (
    <>
      {text.split('\n').map((line, i) => (
        <div key={i} className={line.trim() ? '' : 'spacer'}>
          {line.split(/(\*\*[^*]+\*\*)/g).map((part, j) => (part.startsWith('**') && part.endsWith('**') ? <b key={j}>{part.slice(2, -2)}</b> : <span key={j}>{part}</span>))}
        </div>
      ))}
    </>
  );
}

/** Lets a user plug their own MCP client (Claude Desktop, Cursor...) into their Twiggy account. */
function ConnectAssistant() {
  const [show, setShow] = useState(false);
  const url = `${location.origin}/mcp`;
  const cursor = JSON.stringify({ mcpServers: { twiggy: { url, headers: { Authorization: `Bearer ${getToken()}` } } } }, null, 2);
  return (
    <fieldset>
      <legend>Order from Claude, Cursor or any MCP client</legend>
      {!show ? (
        <button type="button" onClick={() => setShow(true)}>Show my MCP connection details</button>
      ) : (
        <div className="small">
          <p className="muted">Endpoint <code>{url}</code> with this bearer token. Treat it like a password; logging out revokes it.</p>
          <pre className="code">{cursor}</pre>
          <button type="button" onClick={() => navigator.clipboard.writeText(cursor)}>Copy config</button>
        </div>
      )}
    </fieldset>
  );
}

function ProfileModal({ user, onClose, onSaved }: { user: User; onClose: () => void; onSaved: (u: User) => void }) {
  const [form, setForm] = useState<any>({ ...user });
  const [meta, setMeta] = useState<{ cities: string[]; allergens: string[] }>({ cities: [], allergens: [] });
  const [err, setErr] = useState('');
  useEffect(() => {
    api('/api/meta').then(setMeta);
  }, []);
  const set = (k: string, v: unknown) => setForm((f: any) => ({ ...f, [k]: v }));
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const r = await api<{ user: User }>('/api/me', { method: 'PUT', body: { name: form.name, address: form.address, city: form.city, diet: form.diet, allergens: form.allergens, budget: form.budget } });
      onSaved(r.user);
    } catch (e: any) {
      setErr(e.message);
    }
  };
  return (
    <div className="modal" onClick={onClose}>
      <form className="card" onClick={(e) => e.stopPropagation()} onSubmit={save}>
        <h3>Your profile</h3>
        <label>Name<input value={form.name} onChange={(e) => set('name', e.target.value)} /></label>
        <ProfileFields form={form} set={set} meta={meta} />
        <ConnectAssistant />
        {err && <div className="error">{err}</div>}
        <div className="row">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary">Save</button>
        </div>
      </form>
    </div>
  );
}
