/**
 * The one consent statement shown for every clone source (file upload and
 * YouTube alike), and the server's refusal message when it is missing.
 */
export const CLONE_CONSENT_TEXT =
  "I have the right to use this voice, and the speaker has agreed to it being cloned." as const;

export const CLONE_CONSENT_REQUIRED_MESSAGE =
  "Confirm you have the right to use this voice, and that the speaker has agreed to it being cloned." as const;
