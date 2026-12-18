import { build } from 'esbuild'
import { mkdir, writeFile, rename } from 'node:fs/promises'

await mkdir('dist', { recursive: true })
async function emit(name, code) {
  const file = 'dist/' + name + '.js'
  await writeFile(file + '.tmp', code)
  await rename(file + '.tmp', file)
}

const host = await build({
  entryPoints: ['src/index.ts'], bundle: true, platform: 'node', format: 'esm', target: 'node24', write: false,
})
await emit('index', host.outputFiles[0].text)

// Use the shell's React instance and let its module loader own stylesheet disposal.
const { outputFiles } = await build({
  entryPoints: ['src/client.tsx'], outfile: 'dist/client.js', bundle: true, platform: 'browser',
  format: 'cjs', target: 'es2022', jsx: 'automatic', external: ['react', 'react/jsx-runtime'], write: false,
})
const js = outputFiles.find(f => f.path.endsWith('.js')).text
const css = outputFiles.find(f => f.path.endsWith('.css')).text
await emit('client', `window.__ModuleLoader__.load({
  id: 'dsh-model-flow',
  factory: (require) => {
    var module = { exports: {} }; var exports = module.exports;
    ${js}
    return module.exports;
  },
  meta: () => ({ stylesheets: { 'src/panel.css': { text: () => ${JSON.stringify(css)} } } })
});`)
