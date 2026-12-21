import { create } from 'zustand'

export const useModelDialog = create(() => ({
  open: false,
}))

export const openModelDialog = () => useModelDialog.setState({ open: true })

export const closeModelDialog = () => useModelDialog.setState({ open: false })
