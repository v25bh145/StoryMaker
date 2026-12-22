import type { NativeMenuItem } from '@storymaker/manifest'

/**
 * 交给 Electron `Menu.buildFromTemplate` 的菜单项。
 *
 * 单独定义一份（而不是直接用 Electron 的 `MenuItemConstructorOptions`）有两个原因：
 * 一是这份数据在渲染层与主进程之间传输，类型要能安全跨进程；
 * 二是把 `type: 'submenu'` 这类只有渲染层才用的标记挡在这里，见 `toMenuTemplate`。
 */
export interface MenuTemplateItem {
  id?: string
  label?: string
  /** 只会有 normal / checkbox / separator；有 submenu 就是子菜单。 */
  type?: 'normal' | 'checkbox' | 'separator'
  role?: string
  accelerator?: string
  enabled?: boolean
  checked?: boolean
  submenu?: MenuTemplateItem[]
  click?: () => void
}

const isPlainType = (type: NativeMenuItem['type']): type is 'normal' | 'checkbox' | 'separator' =>
  type === 'normal' || type === 'checkbox' || type === 'separator'

/**
 * 把注册表合成的菜单项转成 Electron 的模板。
 *
 * 关键约束：**不要给子菜单项写 `type: 'submenu'`**。在 macOS 上，顶层项一旦显式声明
 * `type: 'submenu'`，Electron 33 会把整条菜单栏渲染成空（`Menu.getApplicationMenu()` 读得到项，
 * 系统菜单栏却只剩苹果图标）。有 `submenu` 字段本身就是子菜单，`type` 只用来区分
 * normal / checkbox / separator。
 */
export function toMenuTemplate(
  items: readonly NativeMenuItem[],
  onCommand?: (commandId: string) => void,
): MenuTemplateItem[] {
  return items.map((item) => {
    const entry: MenuTemplateItem = {}
    if (item.label !== undefined) entry.label = item.label
    if (item.type && isPlainType(item.type)) entry.type = item.type
    if (item.type !== 'separator') entry.enabled = item.enabled ?? true
    if (item.accelerator !== undefined) entry.accelerator = item.accelerator
    if (item.checked !== undefined) entry.checked = item.checked
    if (item.role !== undefined) entry.role = item.role

    const commandId = item.command ?? item.id
    if (commandId !== undefined) entry.id = commandId

    if (item.submenu) {
      entry.submenu = toMenuTemplate(item.submenu, onCommand)
    } else if (commandId && !item.role && item.type !== 'separator' && onCommand) {
      entry.click = () => onCommand(commandId)
    }

    return entry
  })
}
