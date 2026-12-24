import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectConfig } from '../project/config.js'
import type { AgentPack } from './packs.js'

// Best-match agents: what a project part (tier) is built with, and the most specific
// ready agent for its role that fits it. Deterministic: reads manifests, no model calls.

type Tier = ProjectConfig['tiers'][number]

// package.json dependency -> tag
const NPM_TAGS: [RegExp, string][] = [
  [/^react$/, 'react'],
  [/^@angular\/core$/, 'angular'],
  [/^vue$/, 'vue'],
  [/^svelte$/, 'svelte'],
  [/^next$/, 'next'],
  [/^(redux|@reduxjs\/toolkit|react-redux)$/, 'redux'],
  [/^vite$/, 'vite'],
  [/^express$/, 'express'],
  [/^fastify$/, 'fastify'],
  [/^@nestjs\/core$/, 'nestjs'],
  [/^(pg|postgres|pg-promise)$/, 'postgres'],
  [/^(mysql2?|mariadb)$/, 'mysql'],
  [/^(mongodb|mongoose)$/, 'mongodb'],
  [/^@playwright\/test$/, 'playwright'],
  [/^vitest$/, 'vitest'],
  [/^jest$/, 'jest'],
]

// The folders a tier owns: the fixed part of each path glob (web/src/** -> web/src).
function tierRoots(tier: Tier): string[] {
  return [...new Set(tier.paths.map((p) => p.split('/').filter((s) => !/[*?[{]/.test(s)).join('/')))]
}

// package.json files at a tier's roots or the folders above them (web/src -> web/src, web).
function packageJsons(projectDir: string, tier: Tier): string[] {
  const out = new Set<string>()
  for (const root of tierRoots(tier)) {
    const parts = root.split('/').filter(Boolean)
    for (let i = parts.length; i >= 1; i--) {
      const f = join(projectDir, ...parts.slice(0, i), 'package.json')
      if (existsSync(f)) {
        out.add(f)
        break
      }
    }
  }
  return [...out]
}

const depsOf = (file: string): string[] => {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { dependencies?: object; devDependencies?: object }
    return Object.keys({ ...(j.dependencies ?? {}), ...(j.devDependencies ?? {}) })
  } catch {
    return []
  }
}

const DB_TAGS = new Set(['postgres', 'mysql', 'mongodb', 'sqlserver', 'sqlite'])

// What a tier is built with. A db tier is described by its database engine (the project's
// database setting and the drivers it uses) only; the other tiers by their own files, so a
// backend doesn't pick up the project's database engine just because it has one.
export function detectTier(projectDir: string, config: ProjectConfig, tier: Tier, role: string = tier.agent): string[] {
  const tags = new Set<string>()
  const files = packageJsons(projectDir, tier)
  if (files.length) tags.add('node')
  for (const f of files) for (const d of depsOf(f)) for (const [re, tag] of NPM_TAGS) if (re.test(d)) tags.add(tag)
  for (const root of tierRoots(tier)) {
    const dir = join(projectDir, root)
    if (!existsSync(dir)) continue
    try {
      const names = readdirSync(dir)
      if (names.some((n) => n.endsWith('.csproj') || n.endsWith('.sln'))) tags.add('dotnet')
      if (names.includes('pyproject.toml') || names.includes('requirements.txt')) tags.add('python')
      if (names.includes('go.mod')) tags.add('go')
      if (names.includes('pom.xml')) tags.add('java')
    } catch {
      /* not a folder */
    }
  }
  if (role !== 'db') return [...tags].sort()
  const db = new Set([...tags].filter((t) => DB_TAGS.has(t)))
  const engine = (config as { database?: { engine?: string } }).database?.engine
  if (engine) db.add(engine === 'postgresql' ? 'postgres' : engine === 'mssql' ? 'sqlserver' : engine)
  return [...db].sort()
}

// The main technology a tier's specialist is named after: the UI framework for a frontend,
// the runtime for a backend, the engine for a database. null = nothing to specialize in
// (qa, devops, or nothing recognised), so the generic agent stays.
export const PRIMARY: Record<string, string[]> = {
  frontend: ['angular', 'vue', 'svelte', 'react'],
  backend: ['dotnet', 'java', 'go', 'python', 'node'],
  db: ['postgres', 'mysql', 'sqlserver', 'mongodb', 'sqlite'],
}

export function primaryFramework(role: string, tags: string[]): string | null {
  return PRIMARY[role]?.find((t) => tags.includes(t)) ?? null
}

// The name a hired specialist gets: <framework>-<role> (angular-frontend, dotnet-backend).
export const hireName = (role: string, framework: string) => `${framework}-${role}`

// A generic agent: one with no frameworks (frontend, backend, db, qa ...), or one this
// engine doesn't have. Only those are replaced by a specialist; an agent someone chose on
// purpose is kept.
export function isGeneric(agentName: string, packs: AgentPack[]): boolean {
  const p = packs.find((x) => x.manifest.name === agentName)
  return !p || p.manifest.frameworks.length === 0
}

// The role a tier plays: its current agent's role, else the generic agent's name.
export function roleOf(agentName: string, packs: AgentPack[]): string {
  return packs.find((p) => p.manifest.name === agentName)?.manifest.role ?? agentName
}

export interface Match {
  agent: string | null
  score: number
  candidates: { name: string; score: number }[]
}

// The most specific ready agent with this role whose frameworks and traits are all in tags.
// Generic agents (no frameworks) never win a match: a tier keeps its agent when no
// specialist fits.
export function bestAgent(role: string, tags: string[], packs: AgentPack[]): Match {
  const have = new Set(tags)
  const candidates = packs
    .filter((p) => p.manifest.status === 'ready' && p.manifest.role === role && p.manifest.frameworks.length > 0)
    .filter((p) => [...p.manifest.frameworks, ...p.manifest.traits].every((t) => have.has(t)))
    .map((p) => ({ name: p.manifest.name, score: p.manifest.frameworks.length + p.manifest.traits.length }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  return { agent: candidates[0]?.name ?? null, score: candidates[0]?.score ?? 0, candidates }
}
