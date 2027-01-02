import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { PROMPTS, toCopy } from '../../app/services/mcp-prompts'
import { BRAND } from '../../brand'
import { inside, useApp, useLeads } from '../ctx'
import {
  ago,
  allows,
  api,
  orpc,
  type Scope,
  SCOPE_CLS,
  SCOPE_LABEL,
  SCOPES,
  shortDate,
} from '../lib'
import { act, ConfirmButton, CopyButton, Icon, Seg, Switch, toastError, useOneAtATime } from '../ui'

/** A plain-http address that is not this computer: mcp-remote refuses it unless told. */
const plainHttp = (u: string) => {
  const x = URL.parse(u)
  return x?.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(x.hostname)
}

const SIGN_IN_NOTE = 'No token needed: it opens Wingpost, where you pick what it can do.'
const WEB_NOTE = `${SIGN_IN_NOTE} For the web, desktop and phone apps. Their servers call yours, so this address must be https and open to the internet. On Cloudflare, turn off Block AI bots.`

const NO_WEB_NOTE =
  'Its servers call yours, so it needs an https address open to the internet, which this server does not have. From here, connect Claude Desktop, Claude Code or Codex.'

/** What an agent with each token can do: only the tools below, so Full adds nothing to Write. */
export const TOKEN_HELP: Record<Scope, string> = {
  read: 'Agents can look at channels, posts, the inbox, media and analytics. They cannot change anything.',
  draft:
    'Agents can also write drafts and replies for you to look over, and upload media. They cannot publish, schedule or send a reply.',
  write: 'Agents can also schedule, publish, reply, and change or delete scheduled posts.',
  full: 'The same tools as Write: no tool changes settings, channels, access or backups.',
}

/** What an app sees: every channel, or those of one group. Nothing where there are no groups. */
export function PickGroup({
  label,
  value = '',
  onChange,
  disabled,
}: {
  label: string
  value?: string
  onChange: (group?: string) => void
  disabled?: boolean
}) {
  const { groups } = useApp().state
  if (!groups.length && !value) return null
  return (
    <select
      className="input"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value || undefined)}
    >
      <option value="">All channels</option>
      {groups.map((g) => (
        <option key={g.id} value={g.id}>
          Only {g.name}
        </option>
      ))}
      {value && !groups.some((g) => g.id === value) && (
        <option value={value}>A deleted group</option>
      )}
    </select>
  )
}

/** Settings › MCP: the server switch, its tools and the tokens agents use. */
export function Mcp() {
  const { canFull, canDraft, scope: my, tz, state } = useApp()
  const st = useQuery(orpc.mcp.state.queryOptions())
  const toks = useQuery(orpc.tokens.list.queryOptions())
  const [name, setName] = React.useState('')
  const [scope, setScope] = React.useState<Scope>('draft')
  const [made, setMade] = React.useState<{ id: string; name: string; token: string } | null>(null)
  // Done or a revoke takes away the button pressed: focus moves to the list's heading.
  const heading = React.useRef<HTMLHeadingElement>(null)
  const [picked, setClient] = React.useState('')
  /** What is typed of the notes and not saved yet. */
  const [notes, setNotes] = React.useState<string | null>(null)
  const [creating, one] = useOneAtATime()
  const s = st.data
  const leads = useLeads(!!s?.url.startsWith('https:'))
  // With its tokens, not before: they would push what is under them away.
  if (!s || toks.isLoading) return null
  const words = notes ?? s.notes
  const off = s.tools.filter((t) => !t.on).length
  // A revoked token (here or in another tab) is no longer shown.
  const fresh = made && toks.data?.some((k) => k.id === made.id) ? made : null
  const tok = fresh?.token ?? '<your-token>'
  const channel = state.channels.find((c) => c.enabled)?.id ?? 'x'
  const https = s.url.startsWith('https:')
  const client = picked || (https ? 'claude' : 'claude-desktop')
  const CLIENTS: { id: string; label: string; where: string; code: string; note?: string }[] = [
    {
      id: 'claude',
      label: 'Claude',
      where: 'Customize › Connectors › Add custom connector',
      code: s.url,
      note: https ? WEB_NOTE : NO_WEB_NOTE,
    },
    {
      id: 'chatgpt',
      label: 'ChatGPT',
      where: 'chatgpt.com/plugins › + › Add custom MCP server',
      code: s.url,
      note: https ? WEB_NOTE : NO_WEB_NOTE,
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      where: 'Run in your terminal',
      // It signs in only over https, or on this computer.
      ...(plainHttp(s.url)
        ? {
            code: `claude mcp add --transport http ${BRAND.bin} ${s.url} \\\n  --header "Authorization: Bearer ${tok}"`,
          }
        : {
            code: `claude mcp add --transport http ${BRAND.bin} ${s.url}\nclaude mcp login ${BRAND.bin}`,
            note: SIGN_IN_NOTE,
          }),
    },
    {
      id: 'codex',
      label: 'Codex',
      where: 'Run in your terminal',
      code: `codex mcp add ${BRAND.bin} --url ${s.url}`,
      note: SIGN_IN_NOTE,
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      where: 'claude_desktop_config.json',
      // The header goes through env: on Windows, a space inside args breaks the command.
      code: JSON.stringify(
        {
          mcpServers: {
            [BRAND.bin]: {
              command: 'npx',
              // mcp-remote refuses plain http, except on this computer, unless told.
              args: [
                '-y',
                'mcp-remote',
                s.url,
                ...(plainHttp(s.url) ? ['--allow-http'] : []),
                '--header',
                'Authorization:${AUTH_HEADER}',
              ],
              env: { AUTH_HEADER: `Bearer ${tok}` },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: 'cursor',
      label: 'Cursor',
      where: '~/.cursor/mcp.json',
      code: JSON.stringify(
        {
          mcpServers: { [BRAND.bin]: { url: s.url, headers: { Authorization: `Bearer ${tok}` } } },
        },
        null,
        2,
      ),
    },
    {
      id: 'script',
      label: 'A script',
      where: 'Any tool below, in one call',
      code: `curl ${s.url} \\\n  -H "Authorization: Bearer ${tok}" \\\n  -d '${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'create_draft', arguments: { channels: [channel], text: 'Hello' } },
      })}'`,
      note: 'For your own code, n8n or a Shortcut. This one writes a draft. publish_now takes the same and needs a Write token. list_channels gives the ids of your channels.',
    },
    {
      id: 'other',
      label: 'Other',
      where: 'Any client that supports remote MCP servers',
      code: `URL        ${s.url}\nTransport  Streamable HTTP\nHeader     Authorization: Bearer ${tok}`,
      note: 'Gemini (Settings › Connected Apps) and Grok (grok.com/connectors) take only the URL, and then ask you to sign in. Their servers call yours, so it must be https and open to the internet.',
    },
  ]
  const cl = CLIENTS.find((c) => c.id === client)!
  async function create(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return toastError('Give the token a name, like the app it is for.')
    await one(() =>
      act(api.tokens.create({ name: name.trim(), scope }), (r) => {
        setMade({ id: r.row.id, name: r.row.name, token: r.token })
        // The next one may be typed already.
        setName((now) => (now === name ? '' : now))
      }),
    )
  }
  return (
    <div className="mcp">
      {!canFull && (
        <div className="scope-note">
          <Icon n="lock" />
          {canDraft
            ? `${SCOPE_LABEL[my]} session: you can manage tokens up to ${SCOPE_LABEL[my]}. Locked items need more access.`
            : 'Read session: you can look but not change anything.'}
        </div>
      )}
      <section className="card">
        <div className="card-h mcp-h">
          <div className="grow">
            <div className="row">
              <h3>MCP server</h3>
              <span className={s.enabled ? 'st st-ok' : 'st st-off'}>
                {s.enabled ? 'Running' : 'Off'}
              </span>
            </div>
            <p>Let AI assistants use Wingpost. Each one gets only the access you give it.</p>
          </div>
          <Switch
            on={s.enabled}
            onChange={(v) =>
              act(
                api.mcp.setEnabled({ enabled: v }),
                v ? 'MCP server turned on' : 'MCP server turned off',
              )
            }
            label="Turn on the MCP server"
            disabled={!canFull}
          />
        </div>
        <div className="card-b">
          {!s.enabled && (
            <div className="nochs">
              The MCP server is off. Clients cannot connect until you turn it on.
            </div>
          )}
          <div className="field">
            <span className="flabel">Server URL</span>
            <div className="cb-row">
              <code>{s.url}</code>
              <CopyButton text={s.url} />
            </div>
            <span className="fhelp">
              Streamable HTTP. Clients sign in, or send a token in the Authorization header.
            </span>
          </div>
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3>Connect a client</h3>
          <p>Pick your app and paste this.</p>
        </div>
        <div className="card-b">
          <div>
            <Seg
              value={client}
              onChange={setClient}
              options={CLIENTS.map((c) => [c.id, c.label])}
            />
          </div>
          <div className="snip">
            <div className="snip-top">
              <span className="mono small">{cl.where}</span>
              <CopyButton text={cl.code} className="tcopy" />
            </div>
            <pre className="snip-code">{cl.code}</pre>
          </div>
          {cl.code.includes(tok) && (
            <p className="muted small">
              {fresh
                ? `The token for ${fresh.name} is filled in.`
                : canDraft
                  ? 'It needs a token: create one below, and it is filled in here.'
                  : 'It needs a token.'}
            </p>
          )}
          {cl.note && <p className="muted small">{cl.note}</p>}
          {cl.id === 'chatgpt' && cl.note === WEB_NOTE && (
            <p className="muted small">
              OpenAI promises this for ChatGPT Business, Enterprise and Edu, where an admin adds it.
              On a personal plan it may be missing, or only read your posts. Codex and Claude can
              also write them.
            </p>
          )}
          {cl.note === WEB_NOTE && leads?.inside && (
            <p className="err small">
              From this server, {inside(leads)} If it does so everywhere, they cannot connect.
              {leads.host.endsWith('.ts.net') &&
                ' With Tailscale, tailscale funnel opens it to the internet; tailscale serve does not.'}
            </p>
          )}
          {cl.note === WEB_NOTE && leads && !leads.inside && !leads.ipv4 && (
            <p className="err small">
              This server finds no IPv4 address for {leads.host}. Claude connects only to one.
            </p>
          )}
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3 ref={heading} tabIndex={-1}>
            Access tokens
          </h3>
          <p>
            For apps that cannot sign in by themselves. Make one per app, so you can revoke them one
            at a time.{' '}
            {state.groups.length > 0 &&
              'An app can be for the channels of one group only: it cannot see or post on the others.'}
          </p>
        </div>
        <div className="card-b">
          {canDraft && (
            <>
              <form className="tokform" onSubmit={create}>
                <label className="field grow">
                  <span className="flabel">Token name</span>
                  <input
                    className="input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={80}
                    placeholder="For example: Claude Desktop"
                  />
                </label>
                <label className="field tok-scope">
                  <span className="flabel">Access</span>
                  <select
                    className="input"
                    value={scope}
                    onChange={(e) => setScope(e.target.value as Scope)}
                  >
                    {SCOPES.map((x) => (
                      <option key={x} value={x} disabled={!allows(my, x)}>
                        {SCOPE_LABEL[x]}
                        {allows(my, x) ? '' : ' (locked)'}
                      </option>
                    ))}
                  </select>
                </label>
                <button className="btn primary" type="submit" disabled={creating}>
                  <Icon n="plus" /> Create token
                </button>
              </form>
              <p className="muted small">{TOKEN_HELP[scope]}</p>
            </>
          )}
          {fresh && (
            <div className="newtok">
              <div className="small">
                <strong>Copy the token for {fresh.name} now.</strong> You will not see it again. It
                is also filled in above, where an app needs one.
              </div>
              <div className="cb-row">
                <code>{fresh.token}</code>
                <CopyButton text={fresh.token} />
              </div>
              <div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setMade(null)
                    heading.current?.focus()
                  }}
                >
                  Done
                </button>
              </div>
            </div>
          )}
          <div className="toks">
            <div className="tok tok-head">
              <span>Name</span>
              <span>Access</span>
              <span>Created</span>
              <span>Last used</span>
              <span></span>
            </div>
            {(toks.data ?? []).map((k) => (
              <div key={k.id} className="tok">
                <span className="tok-name">
                  <Icon n="key" /> {k.name}
                </span>
                <span className="tok-may">
                  <span className={SCOPE_CLS[k.scope]}>{SCOPE_LABEL[k.scope]}</span>
                  <PickGroup
                    label={`Channels ${k.name} sees`}
                    value={s.groups[k.id]}
                    disabled={!canDraft || !allows(my, k.scope)}
                    onChange={(group) => void act(api.mcp.limit({ id: k.id, group }), 'Saved')}
                  />
                </span>
                <span className="muted">{shortDate(k.createdAt, tz)}</span>
                <span className="muted">{ago(k.lastUsedAt)}</span>
                {canDraft && allows(my, k.scope) ? (
                  <ConfirmButton
                    className="ghost danger"
                    again="Click again to revoke"
                    label={`Revoke ${k.name}`}
                    onConfirm={() =>
                      void act(api.tokens.revoke({ id: k.id }), () => {
                        heading.current?.focus()
                        return `Revoked ${k.name}`
                      })
                    }
                  >
                    Revoke
                  </ConfirmButton>
                ) : (
                  <span
                    className="muted small"
                    title={canDraft ? `Needs a ${SCOPE_LABEL[k.scope]} session` : undefined}
                  >
                    {canDraft ? 'Locked' : 'View only'}
                  </span>
                )}
              </div>
            ))}
            {toks.data?.length === 0 && <div className="empty">No tokens yet.</div>}
          </div>
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3>How to write for you</h3>
          <p>
            Every assistant you connect reads this before it writes a post or a reply. A channel
            group can have its own, in Settings › Channels.
          </p>
        </div>
        <div className="card-b">
          <form
            className="saved-new"
            onSubmit={async (e) => {
              e.preventDefault()
              if (await act(api.mcp.setNotes({ notes: words }), 'Saved'))
                // What was typed while it was on its way stays, to save next.
                setNotes((now) => (now === notes ? null : now))
            }}
          >
            <textarea
              className="input"
              aria-label="How to write for you"
              rows={5}
              maxLength={2000}
              value={words}
              onChange={(e) => setNotes(e.target.value)}
              readOnly={!canFull}
              placeholder="For example: short and friendly, no hashtags. Never promise a delivery date."
            />
            {canFull && (
              <button className="btn sm" type="submit" disabled={words.trim() === s.notes}>
                Save
              </button>
            )}
          </form>
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3>What to ask</h3>
          <p>
            Copy one and paste it to your assistant. Claude Code also lists them when you type /.
          </p>
        </div>
        <div className="card-b">
          <div className="tools">
            {PROMPTS.map((p) => (
              <div key={p.id} className="tool">
                <span className="tool-name">{p.title}</span>
                <span className="grow muted small">{p.desc}</span>
                <CopyButton text={toCopy(p)} what={p.title} />
              </div>
            ))}
          </div>
        </div>
      </section>
      <section className="card">
        <details className="cd-setup">
          <summary>
            Tools{' '}
            <span className="muted small">
              {off ? `${s.tools.length - off} of ${s.tools.length} on` : `All ${s.tools.length} on`}
            </span>
          </summary>
          <p className="muted small">Turn off any tool you don't want assistants to use.</p>
          <div className="tools">
            {s.tools.map((t) => (
              <div key={t.id} className="tool">
                <code className="tool-name">{t.id}</code>
                <span className="grow muted small">{t.desc}</span>
                <span className={SCOPE_CLS[t.scope]}>
                  Needs {SCOPE_LABEL[t.scope].toLowerCase()}
                </span>
                <Switch
                  on={t.on}
                  onChange={(v) => act(api.mcp.setTool({ id: t.id, on: v }))}
                  label={`Allow ${t.id}`}
                  disabled={!canDraft || !allows(my, t.scope)}
                />
              </div>
            ))}
          </div>
          {!canFull && <p className="muted small">Locked tools need more access.</p>}
        </details>
      </section>
      <section className="card">
        <div className="card-h">
          <h3>Recent activity</h3>
          <p>Each call an assistant makes. Changes also show in Activity.</p>
        </div>
        <div className="card-b">
          <div className="acts">
            {s.activity.map((a, i) => (
              <div key={i} className="act">
                <span className={a.ok ? 'adot adot-ok' : 'adot adot-bad'}></span>
                <code className="tool-name">{a.tool}</code>
                <span className="grow small">{a.note}</span>
                <span className="muted small">{a.tokenName}</span>
                <span className="muted small">{ago(a.at)}</span>
              </div>
            ))}
            {!s.activity.length && <div className="empty">No calls yet.</div>}
          </div>
        </div>
      </section>
    </div>
  )
}
