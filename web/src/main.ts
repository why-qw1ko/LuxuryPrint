import { createApp } from 'vue'
import {
  Alert, Button, Card, ConfigProvider, Empty, Input, Modal, Popover,
  Radio, Result, Select, Skeleton, Slider, Tag, Textarea,
} from '@arco-design/web-vue'
import '@arco-design/web-vue/dist/arco.css'
import App from './App.vue'
import router from './router'
import './style.css'

const app = createApp(App)
for (const component of [Alert, Button, Card, ConfigProvider, Empty, Input, Modal, Popover, Radio, Result, Select, Skeleton, Slider, Tag, Textarea]) {
  app.use(component)
}
app.use(router).mount('#app')
