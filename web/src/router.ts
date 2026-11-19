import { createRouter, createWebHistory } from 'vue-router'
import { ensureSession, useSession } from './session'

const { session } = useSession()

const router = createRouter({
  history: createWebHistory(),
  scrollBehavior: () => ({ top: 0 }),
  routes: [
    { path: '/', redirect: '/print' },
    { path: '/login', name: 'login', component: () => import('./views/LoginView.vue'), meta: { title: '登录' } },
    { path: '/print', name: 'print', component: () => import('./views/PrintView.vue'), meta: { title: '创建打印任务', auth: true } },
    { path: '/templates', name: 'templates', component: () => import('./views/TemplatesView.vue'), meta: { title: '打印模板', auth: true, templates: true } },
    { path: '/templates/new', name: 'template-new', component: () => import('./views/TemplateEditorView.vue'), meta: { title: '新建模板', auth: true, templates: true } },
    { path: '/templates/:id/edit', name: 'template-edit', component: () => import('./views/TemplateEditorView.vue'), meta: { title: '编辑模板', auth: true, templates: true } },
    { path: '/devices', name: 'devices', component: () => import('./views/DevicesView.vue'), meta: { title: '设备状态', auth: true } },
    { path: '/jobs', name: 'jobs', component: () => import('./views/JobsView.vue'), meta: { title: '任务历史', auth: true } },
    { path: '/users', name: 'users', component: () => import('./views/UsersView.vue'), meta: { title: '用户管理', auth: true, admin: true } },
    { path: '/:pathMatch(.*)*', name: 'not-found', component: () => import('./views/NotFoundView.vue'), meta: { title: '页面不存在' } },
  ],
})

router.beforeEach(async (to) => {
  await ensureSession()
  if (to.meta.auth && !session.value) return { name: 'login', query: { redirect: to.fullPath } }
  if (to.name === 'login' && session.value) return { name: 'print' }
  if (to.meta.admin && session.value?.role !== 'admin') return { name: 'print' }
  if (to.meta.templates && session.value?.role === 'operator') return { name: 'print' }
})

router.afterEach((to) => {
  document.title = `${to.meta.title || '工作台'} · 远程打印`
})

export default router
