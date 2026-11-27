// mailer.js — 코드 발송용 이메일 전송기.
//
// SMTP 설정이 env로 들어오면 nodemailer로 실제 메일을 보낸다.
// 설정이 없으면(개발/초기 구동) 콘솔에 코드를 찍는 "콘솔 전송" 모드로 떨어진다 —
// 이러면 메일 서버 없이도 전체 흐름을 테스트할 수 있다.
//
// 필요한 env:
//   SMTP_HOST, SMTP_PORT(기본 587), SMTP_USER, SMTP_PASS
//   SMTP_SECURE=1 이면 465 TLS, 아니면 587 STARTTLS
//   MAIL_FROM (예: "Typingcheck <no-reply@typingcheck.work>")
// Gmail을 쓸 경우: SMTP_HOST=smtp.gmail.com, SMTP_PORT=587, SMTP_USER=계정, SMTP_PASS=앱비밀번호.

let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch (e) { /* 콘솔 모드로 */ }

const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_SECURE = process.env.SMTP_SECURE === '1' || SMTP_PORT === 465;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const MAIL_FROM = process.env.MAIL_FROM || SMTP_USER || 'no-reply@localhost';

let transport = null;
function getTransport() {
    if (transport) return transport;
    if (nodemailer && SMTP_HOST && SMTP_USER && SMTP_PASS) {
        transport = nodemailer.createTransport({
            host: SMTP_HOST,
            port: SMTP_PORT,
            secure: SMTP_SECURE,
            auth: { user: SMTP_USER, pass: SMTP_PASS },
        });
    }
    return transport;
}

const enabled = !!(nodemailer && SMTP_HOST && SMTP_USER && SMTP_PASS);

function codeEmailHtml({ brand, pretty, hours }) {
    return `<!doctype html><html><body style="margin:0;background:#f4f5f7;padding:24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;color:#1a1f36">
  <div style="max-width:440px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;box-shadow:0 1px 3px rgba(0,0,0,.08)">
    <div style="font-size:18px;font-weight:700;margin-bottom:8px">${brand}</div>
    <p style="font-size:14px;line-height:1.6;color:#4f566b">아래 접속 토큰을 로컬 프록시(<code>local-proxy-vultr.js</code>) 실행 시 입력하세요. 이 토큰은 <b>${hours}시간</b> 뒤 만료됩니다.</p>
    <div style="margin:24px 0;text-align:center">
      <div style="display:inline-block;font-family:'SFMono-Regular',Consolas,Menlo,monospace;font-size:26px;font-weight:700;letter-spacing:4px;background:#f4f5f7;border-radius:12px;padding:16px 24px;color:#1a1f36">${pretty}</div>
    </div>
    <p style="font-size:12px;color:#8792a2;line-height:1.6">본인이 요청하지 않았다면 이 메일을 무시하세요. 토큰은 계정당 하나만 유효하며, 새로 로그인하면 이전 토큰은 즉시 폐기됩니다.</p>
  </div>
</body></html>`;
}

async function sendCode(to, { brand, pretty, hours }) {
    const subject = `[${brand}] 접속 토큰: ${pretty}`;
    const text = `${brand} 접속 토큰: ${pretty}\n\nlocal-proxy-vultr.js 실행 시 입력하세요. ${hours}시간 뒤 만료됩니다.\n본인이 요청하지 않았다면 무시하세요.`;
    const html = codeEmailHtml({ brand, pretty, hours });

    const t = getTransport();
    if (!t) {
        // 콘솔 전송(개발 모드): 메일 서버가 없어도 흐름 확인 가능.
        console.log('──────────────────────────────────────────');
        console.log(`[MAIL:CONSOLE] to=${to}`);
        console.log(`[MAIL:CONSOLE] ${subject}`);
        console.log(`[MAIL:CONSOLE] 토큰 = ${pretty}  (${hours}시간 유효)`);
        console.log('──────────────────────────────────────────');
        return { mode: 'console' };
    }
    await t.sendMail({ from: MAIL_FROM, to, subject, text, html });
    return { mode: 'smtp' };
}

module.exports = { sendCode, enabled };
