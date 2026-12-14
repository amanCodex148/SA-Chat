import type { AuthDict, UIAuthCallback } from 'matrix-js-sdk'

export type PasswordPrompt = (errorMessage?: string) => Promise<string | null>

export type MatrixUiaErrorLike = {
  errcode?: unknown
  httpStatus?: unknown
  message?: string
  data?: {
    errcode?: unknown
    error?: unknown
    session?: unknown
    flows?: Array<{ stages?: string[] }>
  }
}

export type PasswordUiaOptions = {
  maxAttempts?: number
  cancelledMessage?: string
}

const PASSWORD_AUTH = 'm.login.password'

/**
 * Execute a Matrix User-Interactive Authentication request supporting `m.login.dummy`
 * and `m.login.password` without storing or logging the user's password.
 */
export async function executeWithPasswordUia<T>(
  userId: string,
  makeRequest: (auth: AuthDict | null) => Promise<T>,
  requestPassword: PasswordPrompt,
  options: PasswordUiaOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 5
  const cancelledMessage = options.cancelledMessage ?? 'Authentication was cancelled.'

  try {
    return await makeRequest(null)
  } catch (error) {
    let currentError: unknown = error
    let attemptError: string | undefined

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const details = currentError as MatrixUiaErrorLike
      const flows = details?.data?.flows
      const errcode = details?.errcode ?? details?.data?.errcode
      const isUiaChallenge = (
        errcode === 'M_UNAUTHORIZED'
        || errcode === 'M_FORBIDDEN'
        || details?.httpStatus === 401
      ) && Array.isArray(flows) && flows.length > 0

      if (!isUiaChallenge) {
        throw normalizeUiaFailure(currentError)
      }
      if (typeof details.data?.session !== 'string' || !details.data.session) {
        throw new Error('The homeserver did not provide an interactive authentication session.')
      }

      const session = details.data.session
      const supportsDummyOnly = flows.some((flow) => flow.stages?.length === 1 && flow.stages[0] === 'm.login.dummy')
      const supportsPassword = flows.some((flow) => flow.stages?.includes(PASSWORD_AUTH))

      if (supportsDummyOnly && !attemptError) {
        try {
          return await makeRequest({ type: 'm.login.dummy', session })
        } catch (dummyError) {
          currentError = dummyError
          continue
        }
      }

      if (!supportsPassword) {
        throw new Error('The homeserver requires an interactive authentication method SA Chat cannot complete. No authentication was bypassed.')
      }

      let password = await requestPassword(attemptError)
      if (!password) {
        throw new Error(cancelledMessage)
      }

      const auth: AuthDict & { password?: string } = {
        type: PASSWORD_AUTH,
        identifier: { type: 'm.id.user', user: userId },
        password,
        session,
      }
      try {
        return await makeRequest(auth)
      } catch (retryError) {
        currentError = retryError
        const retryDetails = retryError as MatrixUiaErrorLike
        const retryErrcode = retryDetails?.errcode ?? retryDetails?.data?.errcode
        const canRetry = (
          retryDetails?.httpStatus === 401
          || retryDetails?.errcode === 'M_FORBIDDEN'
          || retryErrcode === 'M_FORBIDDEN'
          || retryErrcode === 'M_UNAUTHORIZED'
        ) && Array.isArray(retryDetails?.data?.flows)
        if (!canRetry) {
          throw normalizeUiaFailure(retryError)
        }
        attemptError = 'Incorrect password. Please try again.'
      } finally {
        password = ''
        auth.password = ''
      }
    }

    throw normalizeUiaFailure(currentError)
  }
}

/**
 * Build a `matrix-js-sdk` `UIAuthCallback` backed by `executeWithPasswordUia`.
 */
export function createPasswordUiAuthCallback<T>(
  userId: string,
  requestPassword: PasswordPrompt,
  options: PasswordUiaOptions = {},
): UIAuthCallback<T> {
  return (makeRequest) => executeWithPasswordUia(userId, makeRequest, requestPassword, options)
}

function normalizeUiaFailure(error: unknown): unknown {
  if (!error || typeof error !== 'object') return error
  const candidate = error as MatrixUiaErrorLike
  const errcode = candidate.errcode ?? candidate.data?.errcode
  if (errcode === 'M_LIMIT_EXCEEDED') {
    return new Error('Too many requests to the Matrix homeserver. Wait a moment and try again.')
  }
  return error
}
