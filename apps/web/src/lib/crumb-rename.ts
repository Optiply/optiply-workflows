import { useEffect } from 'react'
import { create } from 'zustand'

/**
 * Lets a detail page make the breadcrumb's last step (its record's name) editable in place: the breadcrumb lives in
 * the shell, outside the page, so the page hands it the save here while it's mounted.
 */
interface CrumbRename {
  save: ((name: string) => Promise<unknown>) | null
}

export const useCrumbRename = create<CrumbRename>(() => ({ save: null }))

/** Offers renaming from the breadcrumb while the calling page is mounted; `save` null offers nothing. */
export function useOfferCrumbRename(save: ((name: string) => Promise<unknown>) | null) {
  useEffect(() => {
    useCrumbRename.setState({ save })
    return () => useCrumbRename.setState({ save: null })
  }, [save])
}
