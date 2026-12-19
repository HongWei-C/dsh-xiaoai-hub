/**
 * 小米账号密码登录失败的提示分类（原来在 Python 登录脚本里）。
 *
 * Python 只把原始失败信息经本机 stdout 管道交给 Host；Host 在这里归类后只把
 * 固定的提示文字放进状态快照，不把可能带账号信息的原始异常送到页面或日志。
 */
export function classifyLoginFailure(err, otpRequested = false) {
  const text = String(err ?? '')
  const lower = text.toLowerCase()
  if (lower.includes('rate') || text.includes('70022')) {
    return { code: 'rate_limited', message: '小米登录触发了频率限制，请稍后再试。' }
  }
  // 只有确实进入过 OTP 流程，且错误来自 OTP 验证步骤时，才提示验证码问题。
  // 密码错误 70016 的原始 desc 是「登录验证失败」，不能因此误报成验证码错误。
  if (otpRequested && (lower.includes('otp verification failed') || text.includes('验证码'))) {
    return { code: 'otp_failed', message: '验证码不正确或验证已过期，请重试。' }
  }
  if (text.includes('70016') || lower.includes('login auth failed')) {
    return { code: 'login_failed', message: '账号或密码不正确，或小米要求先完成安全验证。请检查后重试。' }
  }
  return { code: 'login_failed', message: '登录失败：请检查账号、密码，或按小米提示完成安全验证。' }
}
