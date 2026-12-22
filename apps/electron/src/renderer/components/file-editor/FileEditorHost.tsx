/**
 * POO-450 (U7): the editor host. Mount points (U8) wrap a file tab with it and
 * provide the mount options; the host owns the registry registration, the
 * session-event bridge reference and the orchestration state, and exposes it
 * all through FileEditorContext. Floating cards rendered by children anchor in
 * the file area's own DOM (AnchoredLayer) — never a body portal.
 */

import type { ReactNode } from 'react'
import { useFileEditor } from './useFileEditor'
import type { FileEditorMountOptions } from './useFileEditor'
import { FileEditorContextProvider } from './FileEditorContext'
import type { FileEditorSendBridge } from './send-instruction'

export interface FileEditorHostProps {
  options: FileEditorMountOptions
  /**
   * Send bridge for point-and-say (U8 wires the shell context's
   * onSendMessage here; App.handleSendMessage takes the params as its 8th
   * optional argument).
   */
  onSendInstruction?: FileEditorSendBridge
  /**
   * U8: resolve a session at SEND time — the project-file overlay (no
   * conversation bound) creates a visible ordinary session through the
   * shell's onCreateSession before the first send.
   */
  resolveSessionId?: () => Promise<string | null> | string | null
  children?: ReactNode
}

export function FileEditorHost({ options, onSendInstruction, resolveSessionId, children }: FileEditorHostProps) {
  const controller = useFileEditor(options, { onSendInstruction, resolveSessionId })
  return <FileEditorContextProvider value={controller}>{children}</FileEditorContextProvider>
}
