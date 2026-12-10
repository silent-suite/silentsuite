const { writeFileSync } = require('node:fs')
const path = require('node:path')

// Record module sources for each emitted client chunk before the static
// export filters out routes. This file stays in .next, outside the bundle.
module.exports = {
  apply(compiler) {
    // SWC's frequency-based mangling can choose different names for identical
    // webpack runtime code across clean builds. Minify just that chunk with a
    // stable alphabet before Next's minimizer processes the remaining chunks.
    compiler.hooks.thisCompilation.tap('AndroidBundleRuntime', (compilation) => {
      const { Compilation, sources } = compiler.webpack
      compilation.hooks.processAssets.tapPromise({
        name: 'AndroidBundleRuntime',
        stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE - 1,
      }, async () => {
        const runtime = compilation.namedChunks.get('webpack')
        for (const file of runtime?.files ?? []) {
          if (!file.endsWith('.js')) continue
          const { source } = compilation.getAsset(file)
          const { minify } = require('next/dist/build/swc')
          const result = await minify(source.source().toString(), {
            compress: { inline: 2 },
            mangle: { reserved: ['AbortSignal'], disableCharFreq: true },
            module: 'unknown',
            output: { comments: false },
          })
          compilation.updateAsset(file, new sources.RawSource(result.code), { minimized: true })
        }
      })
    })

    compiler.hooks.afterEmit.tap('AndroidBundleInventory', (compilation) => {
      const sources = {}
      for (const chunk of compilation.chunks) {
        const resources = new Set()
        function collect(module) {
          const resource = module.nameForCondition?.()
          if (resource && path.isAbsolute(resource)) resources.add(resource)
          // Next's virtual entry modules have no resource file. Their entry
          // loaders are the sources of the code they emit.
          else for (const { loader } of module.loaders ?? []) {
            if (path.isAbsolute(loader) && /\/(next-flight-client-entry-loader|next-client-pages-loader)\.js$/.test(loader)) {
              resources.add(loader)
            }
          }
          for (const nested of module.modules ?? []) collect(nested)
        }
        for (const module of compilation.chunkGraph.getChunkModulesIterable(chunk)) collect(module)
        for (const file of chunk.files) {
          sources[file] = {
            resources: [...resources],
            runtime: chunk.hasRuntime() && compilation.chunkGraph.getNumberOfRuntimeModules(chunk) > 0,
          }
        }
      }
      // Asset modules, such as MapLibre's worker file, are emitted outside the chunk graph; their asset info
      // names the file they were copied from (under its final, content-hashed name).
      for (const { name, info } of compilation.getAssets()) {
        if (!sources[name] && info.sourceFilename) {
          sources[name] = { resources: [path.resolve(compiler.context, info.sourceFilename)], runtime: false }
        }
      }
      writeFileSync(path.join(compiler.outputPath, 'android-bundle-sources.json'), JSON.stringify(sources))
    })
  },
}
