// Stories for the built-in page. They render the page's own components with the
// React inside the OpenUI browser bundle, which preview-head.html loads.
export default {
  framework: { name: '@storybook/html-vite', options: {} },
  stories: ['../web/stories/*.stories.js'],
  // The diagram stories draw with the same mermaid build the inbox serves, at the address the page asks for.
  staticDirs: [{ from: '../node_modules/@openuidev/browser-bundle/dist', to: '/vendor' }, { from: '../node_modules/mermaid/dist/mermaid.min.js', to: '/vendor/mermaid.min.js' }, { from: '../node_modules/prismjs/components', to: '/vendor/prism' }, { from: '../web', to: '/web' }],
  core: { disableTelemetry: true },
};
