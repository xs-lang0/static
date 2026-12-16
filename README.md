# static

CDN bucket for the XS browser SDK. Hosts `xs.wasm` and `xs.js` at
`static.xslang.org`. A daily workflow, `.github/workflows/sync.yml`,
takes `xs.wasm` from the latest [xs](https://github.com/xs-lang0/xs)
release and `xs.js` from [xslang.org](https://xslang.org), where the
playground uses the same file. Edit it there, not here.

```html
<script src="https://static.xslang.org/xs.js"></script>
<script>
  const xs = await loadXS()
  await xs.run('println("hello from the browser")')
</script>
```
