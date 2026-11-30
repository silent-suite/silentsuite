const { writeFileSync } = require('node:fs')
const path = require('node:path')

// Record module sources for each emitted client chunk before the static
// export filters out routes. This file stays in .next, outside the bundle.
module.exports = {
  apply(compiler) {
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
      writeFileSync(path.join(compiler.outputPath, 'android-bundle-sources.json'), JSON.stringify(sources))
    })
  },
}
