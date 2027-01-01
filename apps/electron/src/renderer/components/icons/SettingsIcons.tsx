/**
 * Settings Icons
 *
 * Shared Lucide icon mapping for settings pages, consumed by the
 * SettingsNavigator settings sidebar panel.
 */

import {
  Bell,
  Bot,
  Building2,
  Globe,
  Info,
  Keyboard,
  LockKeyhole,
  MessageSquare,
  Palette,
  Server,
  Settings,
  ShieldCheck,
  Stethoscope,
  Tag,
  UserCircle,
  UserRound,
  Wrench,
} from 'lucide-react'
import type { SettingsSubpage } from '../../../shared/types'

type IconProps = { className?: string }

export const ProfileIcon = ({ className }: IconProps) => <UserRound className={className} />
export const NotificationsSettingsIcon = ({ className }: IconProps) => <Bell className={className} />
export const ConversationSettingsIcon = ({ className }: IconProps) => <MessageSquare className={className} />
// POO-613: the bot reads as「子智能体」— a helper the main agent can hand work to.
export const SubAgentsSettingsIcon = ({ className }: IconProps) => <Bot className={className} />
export const AboutIcon = ({ className }: IconProps) => <Info className={className} />
export const AppSettingsIcon = ({ className }: IconProps) => <Settings className={className} />
export const AccountSecurityIcon = ({ className }: IconProps) => <ShieldCheck className={className} />
export const PermissionGrantsIcon = ({ className }: IconProps) => <LockKeyhole className={className} />
// POO-670 C3: the globe reads as「外部访问」— access reaching beyond this device.
export const ExternalAccessSettingsIcon = ({ className }: IconProps) => <Globe className={className} />
export const AppearanceIcon = ({ className }: IconProps) => <Palette className={className} />
export const InputIcon = ({ className }: IconProps) => <Keyboard className={className} />
export const ToolsSettingsIcon = ({ className }: IconProps) => <Wrench className={className} />
export const WorkspaceIcon = ({ className }: IconProps) => <Building2 className={className} />
export const PermissionsIcon = ({ className }: IconProps) => <ShieldCheck className={className} />
export const LabelsIcon = ({ className }: IconProps) => <Tag className={className} />
export const MessagingSettingsIcon = ({ className }: IconProps) => <MessageSquare className={className} />
export const ServerSettingsIcon = ({ className }: IconProps) => <Server className={className} />
export const ShortcutsIcon = ({ className }: IconProps) => <Keyboard className={className} />
export const PreferencesIcon = ({ className }: IconProps) => <UserCircle className={className} />
export const DiagnosticsIcon = ({ className }: IconProps) => <Stethoscope className={className} />

/**
 * Map of settings subpage IDs to their icon components
 * (consistent with the Lucide names in `shared/menu-schema.ts`).
 */
export const SETTINGS_ICONS: Record<SettingsSubpage, React.ComponentType<IconProps>> = {
  profile: ProfileIcon,
  app: AppSettingsIcon,
  'account-security': AccountSecurityIcon,
  notifications: NotificationsSettingsIcon,
  conversation: ConversationSettingsIcon,
  'sub-agents': SubAgentsSettingsIcon,
  about: AboutIcon,
  'permission-grants': PermissionGrantsIcon,
  'external-access': ExternalAccessSettingsIcon,
  appearance: AppearanceIcon,
  input: InputIcon,
  tools: ToolsSettingsIcon,
  workspace: WorkspaceIcon,
  permissions: PermissionsIcon,
  labels: LabelsIcon,
  messaging: MessagingSettingsIcon,
  server: ServerSettingsIcon,
  shortcuts: ShortcutsIcon,
  preferences: PreferencesIcon,
  diagnostics: DiagnosticsIcon,
}
