import type { Ref } from 'vue'

/**
 * First-run setup's "connection gone" for the pairing panels (InstanceWhatsapp,
 * InstanceTelegram): a 404 on the status fetch or on the QR poll means the
 * connection was deleted meanwhile (unpaired reaper, deleted elsewhere), and
 * setup goes back to the form. Outside setup a 404 is the page's to show.
 *
 * Watches the status fetch's error; returns the check for the QR poll's catch,
 * since the status poll is paused while pairing.
 */
export function useSetupGone(setup: () => boolean, onGone: () => void, statusError: Ref<unknown>) {
  function checkGone(error: unknown) {
    if (setup() && isNotFound(error)) onGone()
  }
  watch(statusError, checkGone, { immediate: true })
  return checkGone
}
