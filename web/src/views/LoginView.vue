<script setup lang="ts">
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { IconArrowRight, IconLock } from '@arco-design/web-vue/es/icon'
import { useSession } from '../session'

const route = useRoute()
const router = useRouter()
const { login, sessionError } = useSession()
const method = ref<'account' | 'key'>('account')
const username = ref('')
const password = ref('')
const secret = ref('')
const busy = ref(false)
const error = ref('')

async function submit() {
  if (busy.value) return
  const account = method.value === 'account'
  if (account ? !username.value.trim() || !password.value : !secret.value) {
    error.value = account ? '请输入用户名和密码。' : '请输入访问密钥。'
    return
  }
  busy.value = true
  error.value = ''
  try {
    await login(account ? { username: username.value.trim(), password: password.value } : { secret: secret.value })
    const requested = route.query.redirect
    const destination = typeof requested === 'string' && requested.startsWith('/') && !requested.startsWith('//')
      && router.resolve(requested).meta.auth ? requested : '/print'
    await router.replace(destination)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '登录失败，请重试。'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="login-card" aria-labelledby="login-title">
    <div class="login-icon"><IconLock aria-hidden="true" /></div>
    <h1 id="login-title">登录工作台</h1>
    <p class="muted">打印用户使用管理员分配的账号登录。</p>
    <a-radio-group v-model="method" type="button" class="login-method" aria-label="登录方式" :disabled="busy" @change="error = ''">
      <a-radio value="account">账号登录</a-radio><a-radio value="key">密钥登录</a-radio>
    </a-radio-group>
    <form class="login-form" @submit.prevent="submit">
      <template v-if="method === 'account'">
        <div class="field-stack"><label for="username">用户名</label><a-input v-model="username" :input-attrs="{ id: 'username', name: 'username', autocomplete: 'username' }" :max-length="32" :disabled="busy" placeholder="输入用户名" /></div>
        <div class="field-stack"><label for="password">密码</label><a-input-password v-model="password" :input-attrs="{ id: 'password', name: 'password', autocomplete: 'current-password' }" :max-length="128" :disabled="busy" placeholder="输入密码" /></div>
      </template>
      <div v-else class="field-stack"><label for="access-key">访问密钥</label><a-input-password v-model="secret" :input-attrs="{ id: 'access-key', autocomplete: 'current-password' }" :max-length="1024" :disabled="busy" placeholder="输入管理员或旧版设备密钥" /></div>
      <a-alert v-if="error || sessionError" type="error" role="alert">{{ error || sessionError }}</a-alert>
      <a-button type="primary" html-type="submit" :loading="busy" long>登录<IconArrowRight aria-hidden="true" /></a-button>
    </form>
  </section>
</template>
