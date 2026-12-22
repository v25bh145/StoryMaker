// Shell and bundled plug-ins use 13px as the interface body size. Keep their
// existing type hierarchy and native defaults until a size is explicitly set.
// Leave editor variables, relative units, icons and third-party CSS alone.
export default {
  plugins: [{
    postcssPlugin: 'storymaker-ui-font-size',
    Once(root) {
      const file = root.source?.input.file?.replaceAll('\\', '/') ?? ''
      if (file.includes('/node_modules/') || !/\/(renderer|ui)\//.test(file)) return
      const tutorial = file.includes('/tutorial/ui/')
      root.walkDecls(/^font(-size)?$/, decl => {
        if (decl.value.includes('var(--sm-editor-')) return
        decl.value = decl.value.replace(/^(\s*(?:[1-9]00\s+)?)(\d+(?:\.\d+)?)px(?=\s|\/|$)/, (match, prefix, size) => {
          if (size < 10 || size > 16) return match
          const offset = Number(size) - 13
          if (tutorial) return prefix + 'max(16px, var(--sm-ui-size, 16px))'
          if (!offset || decl.value.includes('var(--sm-font,')) return prefix + 'var(--sm-ui-size, ' + size + 'px)'
          return prefix + 'calc(var(--sm-ui-size, 13px) ' + (offset < 0 ? '- ' : '+ ') + Math.abs(offset) + 'px)'
        })
      })
    },
  }],
}
