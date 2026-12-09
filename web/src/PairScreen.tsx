import { House, KeyRound } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Role } from '../../shared/protocol.ts';
import { Spinner } from './components.tsx';
import { t as tNow, tNode, useT } from './i18n/index.ts';
import { LanguageInline } from './LanguagePicker.tsx';
import { pairDevice, tokens } from './lib/api.ts';
import { suggestedDeviceName } from './lib/media.ts';

/** One-time pairing: exchanges a code generated on the Mac mini for a device token. */
export function PairScreen({ role, onPaired, autoCode }: { role: Role; onPaired: (token: string) => void; autoCode?: string | null }) {
  const t = useT();
  const [code, setCode] = useState(autoCode ?? '');
  const [name, setName] = useState(() => (role === 'home' ? tNow('pair.defaultNameHome') : suggestedDeviceName()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (c = code) => {
    setBusy(true);
    setError(null);
    try {
      const r = await pairDevice(c, name);
      if (r.device.role !== role) throw new Error(tNow(r.device.role === 'home' ? 'pair.wrongRoleHome' : 'pair.wrongRoleCaller'));
      tokens.set(role, r.token);
      onPaired(r.token);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (autoCode) void submit(autoCode);
  }, [autoCode]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="page" style={{ justifyContent: 'center' }}>
      <div className="hero" style={{ padding: 0 }}>
        <div className="avatar online">
          <House size={42} strokeWidth={1.8} />
        </div>
        <h1 className="title" style={{ margin: '12px 0 0' }}>
          HomeCall
        </h1>
        <p className="muted" style={{ margin: 0 }}>
          {role === 'home' ? t('pair.subtitleHome') : t('pair.subtitleCaller')}
        </p>
      </div>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="section-label" htmlFor="code" style={{ margin: '8px 16px 0' }}>
          {t('pair.code')}
        </label>
        <input id="code" className="input code-input" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} placeholder="XXXXXXXX" maxLength={12} value={code} onChange={(e) => setCode(e.target.value)} />
        <label className="section-label" htmlFor="name" style={{ margin: '8px 16px 0' }}>
          {t('pair.deviceName')}
        </label>
        <input id="name" className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        {error ? <div className="list-note bad">{error}</div> : null}
        <button className="btn-call" style={{ marginTop: 8 }} disabled={busy || code.replace(/\W/g, '').length < 6 || !name.trim()}>
          {busy ? <Spinner /> : <KeyRound size={20} />} {t('pair.submit')}
        </button>
      </form>
      <p className="hint">{tNode('pair.hint', { command: <code>scripts/homecall pair</code> })}</p>
      <div className="row" style={{ justifyContent: 'center' }}>
        <LanguageInline />
      </div>
    </div>
  );
}
