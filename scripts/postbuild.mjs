import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

// Vite emits dist/src/index.html because the source template lives in src/.
// Make it the site root with correct relative asset paths, and also refresh
// the prebuilt files at the repository root so branch-root GitHub Pages works
// without needing a build step on GitHub's side.
const html = readFileSync('dist/src/index.html', 'utf8').replaceAll('../app/', './app/')
writeFileSync('dist/index.html', html)
rmSync('dist/src', { recursive: true, force: true })

writeFileSync('index.html', html)
rmSync('app', { recursive: true, force: true })
cpSync('dist/app', 'app', { recursive: true })
cpSync('public', 'dist/public', { recursive: true })
