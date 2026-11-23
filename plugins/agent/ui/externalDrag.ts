import { useEffect } from 'react'
import { sdk } from './api'

/**
 * 窗口外有文件被拖进来时向 shell 举手。
 *
 * 插件窗口自己收得到 dragover，但它上面的 drop 事件 shell 看不到；先说一声，
 * shell 就会盖一层遮罩把后面的拖动接过去。dragover 会一直重复触发，所以每
 * 400ms 只报一次。
 */
export function useExternalDragArmed(): void {
  useEffect(() => {
    let asked = 0
    const onDragOver = (event: DragEvent): void => {
      const types = event.dataTransfer?.types
      if (!types || !Array.from(types).includes('Files')) return
      const now = Date.now()
      if (now - asked < 400) return
      asked = now
      sdk.beginExternalDrag()
    }
    window.addEventListener('dragover', onDragOver, true)
    return () => window.removeEventListener('dragover', onDragOver, true)
  }, [])
}
