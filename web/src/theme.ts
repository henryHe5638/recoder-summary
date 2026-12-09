import { ref } from 'vue'

type Theme = 'light' | 'dark'

const THEME_KEY = 'theme'
const media = window.matchMedia('(prefers-color-scheme: dark)')
const saved = localStorage.getItem(THEME_KEY)

const theme = ref<Theme>(saved === 'light' || saved === 'dark' ? saved : media.matches ? 'dark' : 'light')

function apply() {
  document.documentElement.dataset.theme = theme.value
  document.documentElement.style.colorScheme = theme.value
}

export function initTheme() {
  apply()
}

export function useTheme() {
  function toggle() {
    theme.value = theme.value === 'dark' ? 'light' : 'dark'
    localStorage.setItem(THEME_KEY, theme.value)
    apply()
  }
  return { theme, toggle }
}

media.addEventListener('change', (e) => {
  if (!localStorage.getItem(THEME_KEY)) {
    theme.value = e.matches ? 'dark' : 'light'
    apply()
  }
})
