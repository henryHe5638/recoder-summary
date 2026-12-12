/**
 * 前端路由与登录守卫：无 token 一律跳登录页。
 */
import { createRouter, createWebHistory } from 'vue-router'
import Login from './views/Login.vue'
import Home from './views/Home.vue'
import Detail from './views/Detail.vue'
import Settings from './views/Settings.vue'
import Admin from './views/Admin.vue'
import Chat from './views/Chat.vue'

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/login', component: Login },
    { path: '/', component: Home },
    { path: '/recording/:id', component: Detail },
    { path: '/chat', component: Chat },
    { path: '/settings', component: Settings },
    { path: '/admin', component: Admin },
  ],
})

router.beforeEach((to) => {
  if (to.path !== '/login' && !localStorage.getItem('token')) return '/login'
})
