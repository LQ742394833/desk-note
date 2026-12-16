<script setup lang="ts">
import { computed, type CSSProperties } from 'vue'

type IconName = 'close' | 'download' | 'save' | 'check' | 'pin' | 'trash' | 'spinner' | 'plus' | 'sync' | 'bolt'

const props = withDefaults(defineProps<{
  name: IconName
  size?: number
  spin?: boolean
}>(), {
  size: 18,
  spin: false
})

// 描边图标集合；填充型图标（如 bolt）由下方 filledPaths 单独提供，不在此列
const iconPaths: Partial<Record<IconName, string[]>> = {
  close: ['M5 5l14 14', 'M19 5 5 19'],
  download: ['M12 3v11', 'm7 10 5 5 5-5', 'M4 20h16'],
  save: ['M5 3h11l3 3v15H5z', 'M8 3v6h8V3', 'M9 16h6v5H9'],
  check: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z', 'm8 12 2.5 2.5L16 9'],
  // 斜置推钉：左上菱形钉帽 + 斜向针身，贴合参考图的斜插推钉
  pin: ['M5.6 3.8 3.8 5.6 8.4 10.2 10.2 8.4Z', 'M9.2 9.2 18 18'],
  // 带盖垃圾桶：桶盖 + 提手 + 桶身竖条纹
  trash: ['M4.5 6.5h15', 'M9 6.5V4.8h6v1.7', 'M6.5 6.5 7.4 20h9.2l.9-13.5', 'M10 9.5v7', 'M14 9.5v7'],
  spinner: ['M12 3a9 9 0 1 0 9 9', 'M12 3v4'],
  plus: ['M12 5v14', 'M5 12h14'],
  sync: ['M20 11a8 8 0 0 0-14-4L4 9', 'M4 5v4h4', 'M4 13a8 8 0 0 0 14 4l2-2', 'M20 19v-4h-4']
}

// 填充型图标：闪电来自用户提供的 SVG，等比缩放到 24 视窗，保留原路径比例
const filledPaths: Partial<Record<IconName, string>> = {
  bolt: 'M8.9 2.7h8.4l-3.2 6.3 5.4 0-11.4 13.1 3.3-8.4H5.2z'
}

const style = computed<CSSProperties>(() => ({ width: `${props.size}px`, height: `${props.size}px` }))
// 填充图标单独决定 fill/stroke，描边图标沿用外层 svg 的描边设置
const isFilled = computed(() => props.name in filledPaths)
// 统一成路径数组：填充图标只有一条路径，描边图标可能有多条
const paths = computed<string[]>(() => {
  if (isFilled.value) {
    const filled = filledPaths[props.name]
    return filled ? [filled] : []
  }
  return iconPaths[props.name] ?? []
})
</script>

<template>
  <svg class="icon-glyph" :class="{ 'icon-glyph-spin': spin || name === 'spinner' }" :style="style" viewBox="0 0 24 24" :fill="isFilled ? 'currentColor' : 'none'" :stroke="isFilled ? 'none' : 'currentColor'" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path v-for="path in paths" :key="path" :d="path" />
  </svg>
</template>
