export default defineNuxtConfig({
  modules: [
    '../../../src/module',
  ],

  compatibilityDate: '2024-12-13',

  auth: {
    serverUtilsOnly: true,
    webAuthn: true,
  },
})
