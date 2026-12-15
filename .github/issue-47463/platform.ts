export const CLIENT_PLATFORM: NodeJS.Platform = navigator.userAgent.includes('Windows')
  ? 'win32'
  : navigator.userAgent.includes('Mac')
    ? 'darwin'
    : 'linux'
export const useAppStore = {
  getState(): never {
    throw Error('The foreground terminal should not need the workspace store')
  }
}
