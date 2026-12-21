// 技能分区：搜索行 + 技能行（现版本 + 已记录版本 + 管理动作）+ 导入脚注。
// 版本（2026-12-21 甲档）：现版本随 SKILL.md frontmatter（缺省 1）；已记录版本=库里的快照（版本不可变）。
// 上传新版本/摘牌是管理员动作（服务端闸=项目 manage，与服务端 manage 判定一致的 isAdmin 做界面闸）；
// 摘牌只把目录移出 SKILLS/，快照留存——钉住该技能的 Agent 照常解析。
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { toApiError } from '@/lib/api'
import { trpc, useTRPC } from '@/lib/trpc'
import { useAuth } from '@/lib/auth'
import { Rows, SectionHeader, SettingRow } from './setting-row'
import type { SkillInfo } from './types'

/** 上传新版本的草稿：整份 SKILL.md 全文 + 可选版本号（省略=文件 frontmatter 说了算，缺省 1） */
type UploadDraft = { identifier: string; content: string; version: string }
/** 摘牌确认的目标 */
type RetireTarget = { identifier: string; name: string }

export function SkillsSection({ skills }: { skills: SkillInfo[] }) {
  const { t } = useTranslation()
  const { isAdmin } = useAuth()
  const qc = useQueryClient()
  const api = useTRPC()
  const [query, setQuery] = useState('')
  const [upload, setUpload] = useState<UploadDraft | null>(null)
  const [retire, setRetire] = useState<RetireTarget | null>(null)

  const uploadMut = useMutation({
    mutationFn: (draft: UploadDraft) => trpc.skillVersionUpload.mutate({
      identifier: draft.identifier,
      content: draft.content,
      ...(draft.version.trim() ? { version: draft.version.trim() } : {}),
    }),
    onSuccess: async result => {
      setUpload(null)
      await qc.invalidateQueries(api.skills.pathFilter())
      toast.success(t('page.settings.skills.uploadDone', { version: result.version }))
    },
    onError: e => toast.error(t('page.settings.skills.saveFailed', { msg: toApiError(e).message })),
  })
  const retireMut = useMutation({
    mutationFn: (identifier: string) => trpc.skillRetire.mutate({ identifier }),
    onSuccess: async () => {
      setRetire(null)
      await qc.invalidateQueries(api.skills.pathFilter())
      toast.success(t('page.settings.skills.retireDone'))
    },
    onError: e => toast.error(t('page.settings.skills.saveFailed', { msg: toApiError(e).message })),
  })

  /** 选文件：把整份 SKILL.md 读进正文框；版本框留着（文件 frontmatter 里有 version 就以它为准） */
  const pickFile = async (file: File | undefined, draft: UploadDraft) => {
    if (!file) return
    setUpload({ ...draft, content: await file.text() })
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return skills
    return skills.filter(
      s =>
        s.name.toLowerCase().includes(q) ||
        s.identifier.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q),
    )
  }, [skills, query])

  return (
    <section className="flex max-w-[860px] flex-col">
      <SectionHeader title={t('page.settings.skills.title')} desc={t('page.settings.skills.desc')} />
      <Rows>
        <SettingRow title={t('page.settings.skills.searchLabel')}>
          <Input
            className="w-[240px]"
            placeholder={t('page.settings.skills.searchPlaceholder')}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </SettingRow>
        {filtered.map(s => (
          <div key={s.identifier}>
            <SettingRow
              title={
                <>
                  {s.name} <span className="font-mono text-xs font-normal text-muted-foreground/70">{s.identifier}</span>
                </>
              }
              desc={
                <>
                  {s.description}
                  <span className="mt-0.5 block">
                    {t('page.settings.skills.versions')}：
                    {s.versions.length > 0
                      ? s.versions.map(v => (
                          <Badge key={v} variant={v === s.version ? 'default' : 'outline'} className="mr-1 font-mono">
                            {v}
                          </Badge>
                        ))
                      : <span className="font-mono">{s.version}</span>}
                  </span>
                </>
              }
            >
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Badge variant="secondary" className="font-mono">{t('page.settings.skills.version')} {s.version}</Badge>
                {isAdmin && (
                  <Button type="button" size="sm" variant="outline" disabled={uploadMut.isPending || retireMut.isPending || upload !== null || retire !== null}
                    onClick={() => { setRetire(null); setUpload({ identifier: s.identifier, content: '', version: '' }) }}>
                    {uploadMut.isPending && uploadMut.variables?.identifier === s.identifier && <Loader2 className="animate-spin" />}
                    {t('page.settings.skills.upload')}
                  </Button>
                )}
                {isAdmin && (
                  <Button type="button" size="sm" variant="destructive" disabled={uploadMut.isPending || retireMut.isPending || upload !== null || retire !== null}
                    onClick={() => { setUpload(null); setRetire({ identifier: s.identifier, name: s.name }) }}>
                    {t('page.settings.skills.retire')}
                  </Button>
                )}
              </div>
            </SettingRow>
            {upload?.identifier === s.identifier && (
              <form
                className="mt-3 flex flex-col gap-3 border-t py-3"
                onSubmit={e => {
                  e.preventDefault()
                  if (!uploadMut.isPending && upload.content.trim()) uploadMut.mutate(upload)
                }}
              >
                <h3 className="text-sm font-medium">{t('page.settings.skills.uploadTitle', { name: s.name })}</h3>
                <p className="text-xs text-muted-foreground">{t('page.settings.skills.uploadHint')}</p>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1.5">
                    <Label htmlFor={`skill-version-${s.identifier}`} className="shrink-0">{t('page.settings.skills.versionLabel')}</Label>
                    <Input id={`skill-version-${s.identifier}`} className="w-28" value={upload.version}
                      placeholder={t('page.settings.skills.versionPlaceholder')}
                      onChange={e => setUpload({ ...upload, version: e.target.value })} />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Label htmlFor={`skill-file-${s.identifier}`} className="shrink-0">{t('page.settings.skills.pickFile')}</Label>
                    <input id={`skill-file-${s.identifier}`} type="file" accept=".md,text/markdown" className="text-xs"
                      onChange={e => void pickFile(e.target.files?.[0], upload)} />
                  </div>
                </div>
                <Textarea rows={10} required className="font-mono text-xs" value={upload.content}
                  placeholder={t('page.settings.skills.contentPlaceholder')}
                  onChange={e => setUpload({ ...upload, content: e.target.value })} />
                <div className="flex gap-2">
                  <Button type="submit" size="sm" disabled={uploadMut.isPending || !upload.content.trim()}>
                    {uploadMut.isPending && <Loader2 className="animate-spin" />}
                    {t('page.settings.skills.save')}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" disabled={uploadMut.isPending} onClick={() => setUpload(null)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </form>
            )}
            {retire?.identifier === s.identifier && (
              <div className="flex flex-wrap items-center gap-2 pb-3 pt-1 text-xs" role="status">
                <p>{t('page.settings.skills.retireHint', { name: retire.name })}</p>
                <Button type="button" size="sm" variant="destructive" disabled={retireMut.isPending} onClick={() => retireMut.mutate(retire.identifier)}>
                  {retireMut.isPending && <Loader2 className="animate-spin" />}
                  {t('common.confirm')}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={retireMut.isPending} onClick={() => setRetire(null)}>
                  {t('common.cancel')}
                </Button>
              </div>
            )}
          </div>
        ))}
      </Rows>
      <p className="mt-2.5 text-xs text-muted-foreground/70">
        {t('page.settings.skills.importHead')}
        <code className="rounded bg-muted px-1 py-0.5 font-mono">git clone https://github.com/anthropics/skills &amp;&amp; cp -r skills/&lt;name&gt; SKILLS/</code>
        {t('page.settings.skills.importTail')}
      </p>
    </section>
  )
}
