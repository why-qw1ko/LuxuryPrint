<template>
  <section class="not-found">
    <a-result status="404" title="找不到页面" subtitle="请检查地址，或返回打印工作台。">
      <template #extra><RouterLink to="/print"><a-button type="primary">返回工作台</a-button></RouterLink></template>
    </a-result>
  </section>
</template>
