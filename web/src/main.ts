// 应用入口：挂载 Pinia 与路由。
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { router } from './router'
import { initTheme } from './theme'
import './style.css'

initTheme()

createApp(App).use(createPinia()).use(router).mount('#app')
