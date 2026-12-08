import { useState, type FormEvent, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { ConfigResponse } from '@/components/legion/types'
import { j } from '@/lib/api'
import type { ArAction, ArCreate, ArSession } from '@/lib/ar'

interface ArPanelProps {
  sessions: ArSession[]
  active: ArSession | undefined
  loading: boolean
  listError: string | undefined
  actionError: string | null
  busy: 'create' | ArAction['action'] | null
  switchingBlocked: boolean
  dirty: boolean
  outOfDate: boolean
  nameError: (name: string) => string
  onRefresh: () => void
  onSelect: (id: string) => Promise<boolean>
  onCreate: (input: ArCreate) => Promise<boolean>
  onAction: (payload: ArAction) => Promise<boolean>
  onOpenWorkflow: (name: string) => void
}

function ArSection({ title, children }: { title: string; children: ReactNode }) {
  return <section className="space-y-2 border-t pt-3"><h3 className="text-sm font-semibold">{title}</h3>{children}</section>
}

function ArCreateForm({ disabled, nameError, onCreate }: Pick<ArPanelProps, 'nameError' | 'onCreate'> & { disabled: boolean }) {
  const { t } = useTranslation()
  const [goal, setGoal] = useState('')
  const [name, setName] = useState('')
  const [modelRef, setModelRef] = useState('')
  const [error, setError] = useState('')
  const config = useQuery({ queryKey: ['config'], queryFn: () => j<ConfigResponse>('/api/config') })
  const catalog = Object.entries(config.data?.config?.harnesses?.pi?.providers ?? {}).flatMap(([provider, value]) =>
    (value?.models ?? []).map((model) => [model, `${model} (${provider})`] as const),
  )
  const models = [...new Map(catalog)].map(([value, label]) => ({ value, label }))
  const model = modelRef || models[0]?.value || ''
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (disabled || !goal.trim() || !model) return
    const err = nameError(name.trim())
    setError(err)
    if (!err) void onCreate({ goal: goal.trim(), name: name.trim(), modelRef: model })
  }
  return (
    <form className="space-y-3" onSubmit={submit}>
      <div className="space-y-1.5">
        <Label htmlFor="ar-goal">{t('page.flow.ar.goal')}</Label>
        <Textarea id="ar-goal" value={goal} required placeholder={t('page.flow.ar.goalPlaceholder')} onChange={(e) => setGoal(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="ar-name">{t('page.flow.ar.name')}</Label>
        <Input id="ar-name" value={name} required aria-invalid={!!error} onChange={(e) => { setName(e.target.value); setError('') }} />
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="ar-model">{t('page.flow.modelLabel')}</Label>
        <Select items={models} value={model || null} onValueChange={(value) => setModelRef(String(value ?? ''))}>
          <SelectTrigger id="ar-model" size="sm" className="w-full">
            <SelectValue placeholder={t('page.flow.modelUnset')} />
          </SelectTrigger>
          <SelectContent>
            {models.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
          </SelectContent>
        </Select>
        {config.isPending && <p className="text-xs text-muted-foreground">{t('page.flow.modelsLoading')}</p>}
        {!config.isPending && !models.length && <p className="text-xs text-destructive">{t('page.flow.noModels')}</p>}
      </div>
      <Button type="submit" size="sm" disabled={disabled || !goal.trim() || !name.trim() || !model}>{t('page.flow.ar.create')}</Button>
    </form>
  )
}

function ArSessionDetails({ session, busy, switchingBlocked, dirty, outOfDate, onAction, onSelect, onOpenWorkflow }: {
  session: ArSession
} & Pick<ArPanelProps, 'busy' | 'switchingBlocked' | 'dirty' | 'outOfDate' | 'onAction' | 'onSelect' | 'onOpenWorkflow'>) {
  const { t } = useTranslation()
  const [answers, setAnswers] = useState<Record<string, string>>({})
  // A refresh or a draft save may advance the revision without changing the questions.
  // Keep typed answers until submitted; send only questions from the current round.
  const sendAnswers = async () => {
    const values = Object.fromEntries(session.questions.map((q) => [q.id, (answers[q.id] ?? '').trim()]))
    if (await onAction({ action: 'answer', answers: values })) setAnswers({})
  }
  const canRequest = !busy && session.status !== 'opened' && !dirty && !outOfDate
  const canUseDraft = canRequest && session.status !== 'running'
  const canRetryRound = canRequest && !session.questions.length
  const designIssues = session.designIssues ?? []
  const ready = session.status === 'ready' && !session.questions.length && !designIssues.length
  const confirmed = session.confirmedVersion === session.version
  const role = (value: string) => t(`page.flow.ar.roles.${value}`, { defaultValue: value })
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{t(`page.flow.ar.status.${session.status}`)}</Badge>
          <span className="text-xs text-muted-foreground">{t('page.flow.ar.roundVersion', { round: session.round, version: session.version })}</span>
          {confirmed && <Badge variant="secondary">{t('page.flow.ar.confirmed')}</Badge>}
        </div>
        <p className="whitespace-pre-wrap break-words text-sm">{session.goal}</p>
        <p className="break-words text-xs text-muted-foreground">{session.modelRef}</p>
      </div>
      {outOfDate && (
        <div role="status" className="space-y-2 rounded-md border border-amber-500/50 p-2 text-xs">
          <p>{t('page.flow.ar.outOfDate')}</p>
          <Button size="sm" variant="outline" disabled={switchingBlocked} onClick={() => void onSelect(session.id)}>{t('page.flow.ar.reloadDraft')}</Button>
        </div>
      )}
      {dirty && <p className="text-xs text-muted-foreground">{t('page.flow.ar.saveBeforeActions')}</p>}
      <div className="flex flex-wrap gap-2">
        {session.status === 'opened' && session.opened ? (
          <Button size="sm" disabled={switchingBlocked} onClick={() => onOpenWorkflow(session.opened!)}>{t('page.flow.ar.goToWorkflow')}</Button>
        ) : (
          <>
            {(session.status === 'idle' || session.status === 'failed' || session.status === 'running' || (ready && session.issues.length > 0)) && !session.questions.length && (
              <Button size="sm" disabled={!canRetryRound} onClick={() => void onAction({ action: 'round' })}>
                {t(session.status === 'failed' || session.status === 'running' ? 'page.flow.ar.retryRound' : session.round ? 'page.flow.ar.continueRound' : 'page.flow.ar.startRound')}
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={!canRequest} onClick={() => void onAction({ action: 'diagnose' })}>{t('page.flow.ar.diagnose')}</Button>
            <Button size="sm" variant="outline" disabled={!canUseDraft || !ready || confirmed} onClick={() => void onAction({ action: 'confirm' })}>{t('page.flow.ar.confirm')}</Button>
            <Button size="sm" disabled={!canUseDraft || !ready || !confirmed || !!session.issues.length} onClick={() => void onAction({ action: 'open' })}>{t('page.flow.ar.open')}</Button>
          </>
        )}
      </div>
      {session.questions.length > 0 && (
        <ArSection title={t('page.flow.ar.questions')}>
          {session.questions.map((q) => (
            <div key={q.id} className="space-y-2 rounded-md border p-3">
              <Badge variant="secondary">{role(q.role)}</Badge>
              <Label htmlFor={`ar-answer-${q.id}`} className="block leading-5">{q.text}</Label>
              {q.recommendation && (
                <p className="whitespace-pre-wrap break-words text-xs"><strong>{t('page.flow.ar.recommendation')}</strong> {q.recommendation}</p>
              )}
              {q.impact && <p className="whitespace-pre-wrap break-words text-xs"><strong>{t('page.flow.ar.impact')}</strong> {q.impact}</p>}
              {!!q.dependsOn.length && (
                <p className="break-words text-xs text-muted-foreground">
                  {t('page.flow.ar.dependsOn')} {q.dependsOn.map((id) => session.decisions.find((d) => d.id === id)?.text ?? session.questions.find((item) => item.id === id)?.text ?? id).join('; ')}
                </p>
              )}
              <Textarea
                id={`ar-answer-${q.id}`}
                placeholder={t('page.flow.ar.answerPlaceholder')}
                value={answers[q.id] ?? ''}
                disabled={session.status !== 'waiting' || !!busy}
                onChange={(e) => setAnswers((old) => ({ ...old, [q.id]: e.target.value }))}
              />
              {q.recommendation && (
                <Button size="sm" variant="outline" disabled={session.status !== 'waiting' || !!busy} onClick={() => setAnswers((old) => ({ ...old, [q.id]: q.recommendation }))}>
                  {t('page.flow.ar.useRecommendation')}
                </Button>
              )}
            </div>
          ))}
          {session.status === 'waiting' && (
            <Button size="sm" disabled={!canUseDraft || session.questions.some((q) => !answers[q.id]?.trim())} onClick={() => void sendAnswers()}>{t('page.flow.ar.submitAnswers')}</Button>
          )}
        </ArSection>
      )}
      {designIssues.length > 0 && (
        <ArSection title={t('page.flow.ar.designIssues')}>
          <ul className="list-disc space-y-1 pl-4 text-xs text-destructive">
            {designIssues.map((issue, i) => <li key={i} className="break-words">{issue}</li>)}
          </ul>
        </ArSection>
      )}
      {!!session.issues.length && (
        <ArSection title={t('page.flow.ar.validation')}>
          <ul className="list-disc space-y-1 pl-4 text-xs text-destructive">
            {session.issues.map((issue, i) => <li key={i} className="break-words">{issue}</li>)}
          </ul>
        </ArSection>
      )}
      {!!session.decisions.length && (
        <ArSection title={t('page.flow.ar.decisions')}>
          <ul className="space-y-2">
            {session.decisions.map((d) => (
              <li key={`${d.id}:${d.round}`} className="space-y-1 rounded-md border p-2 text-sm">
                <div className="text-xs text-muted-foreground">{role(d.role)} · {t('page.flow.ar.round', { round: d.round })}</div>
                <p className="break-words">{d.text}</p>
                <p className="whitespace-pre-wrap break-words font-medium">{d.answer}</p>
                {session.status !== 'opened' && (
                  <Button size="sm" variant="ghost" disabled={!canUseDraft} onClick={() => void onAction({ action: 'reopen', questionId: d.id })}>{t('page.flow.ar.reopen')}</Button>
                )}
              </li>
            ))}
          </ul>
        </ArSection>
      )}
      {!!session.diagnosis.length && <ArSection title={t('page.flow.ar.diagnosis')}><ArNotes notes={session.diagnosis} /></ArSection>}
      {!!session.messages.length && <ArSection title={t('page.flow.ar.messages')}><ArNotes notes={session.messages} /></ArSection>}
    </div>
  )
}

function ArNotes({ notes }: { notes: ArSession['messages'] }) {
  const { t } = useTranslation()
  return (
    <ul className="space-y-2">
      {notes.map((note, i) => (
        <li key={i} className="space-y-1 rounded-md bg-muted p-2">
          <span className="text-xs font-medium">{t(`page.flow.ar.roles.${note.role}`)}</span>
          <p className="whitespace-pre-wrap break-words text-xs">{note.text}</p>
        </li>
      ))}
    </ul>
  )
}

export function ArPanel(props: ArPanelProps) {
  const { t } = useTranslation()
  const [creating, setCreating] = useState(!props.active)
  const sessions = props.sessions.map((s) => ({ value: s.id, label: s.name }))
  return (
    <aside aria-label={t('page.flow.ar.title')} className="row-start-1 max-h-[55vh] min-w-0 space-y-4 overflow-y-auto rounded-lg border bg-card p-3 lg:col-start-2 lg:max-h-[max(460px,calc(100vh-240px))]">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold">{t('page.flow.ar.title')}</h2>
        <p className="text-xs leading-5 text-muted-foreground">{t('page.flow.ar.description')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={!!props.busy} onClick={props.onRefresh}>{t('common.refresh')}</Button>
        {!creating && <Button size="sm" variant="outline" disabled={props.switchingBlocked} onClick={() => setCreating(true)}>{t('page.flow.ar.newSession')}</Button>}
        {creating && props.active && <Button size="sm" variant="ghost" disabled={!!props.busy} onClick={() => setCreating(false)}>{t('page.flow.ar.backToSession')}</Button>}
      </div>
      {props.loading && <p role="status" className="text-xs text-muted-foreground">{t('page.flow.ar.loading')}</p>}
      {props.listError && <p role="alert" className="break-words text-xs text-destructive">{t('page.flow.ar.listError')} {props.listError}</p>}
      {props.actionError && <p role="alert" className="break-words text-xs text-destructive">{props.actionError}</p>}
      {props.busy && (
        <p role="status" className="text-xs text-muted-foreground">{t(props.busy === 'round' ? 'page.flow.ar.runningRound' : 'page.flow.ar.savingAction')}</p>
      )}
      {sessions.length > 0 && (
        <div className="space-y-1.5">
          <Label htmlFor="ar-session">{t('page.flow.ar.sessions')}</Label>
          <Select
            items={sessions}
            value={props.active?.id ?? null}
            disabled={props.switchingBlocked}
            onValueChange={(id) => {
              if (id) void props.onSelect(id).then((ok) => { if (ok) setCreating(false) })
            }}
          >
            <SelectTrigger id="ar-session" size="sm" className="w-full"><SelectValue placeholder={t('page.flow.ar.chooseSession')} /></SelectTrigger>
            <SelectContent>
              {sessions.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )}
      {creating ? (
        <ArCreateForm disabled={!!props.busy || props.switchingBlocked} nameError={props.nameError} onCreate={async (input) => {
          const ok = await props.onCreate(input)
          if (ok) setCreating(false)
          return ok
        }} />
      ) : props.active ? (
        <ArSessionDetails key={props.active.id} session={props.active} {...props} />
      ) : null}
    </aside>
  )
}
