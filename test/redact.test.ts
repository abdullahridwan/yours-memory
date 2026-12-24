import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redact } from '../src/redact.ts'

// Built from pieces so no scanner mistakes these invented values for real ones.
const x = (prefix: string, n: number) => prefix + 'Ab3dE9fGh2'.repeat(10).slice(0, n)

const secrets: [string, string][] = [
  ['openai', x('sk-', 40)],
  ['openai project', x('sk-proj-', 60)],
  ['anthropic', x('sk-ant-api03-', 80)],
  ['github', x('ghp_', 36)],
  ['github oauth', x('gho_', 36)],
  ['github fine', x('github_pat_', 40)],
  ['gitlab', x('glpat-', 20)],
  ['slack bot', x('xoxb-1234567890-', 24)],
  ['aws', 'AKIA' + 'Q7XK2MNPLR4TV8WZ'],
  ['google', x('AIza', 35)],
  ['hugging face', x('hf_', 34)],
  ['npm', x('npm_', 36)],
  ['stripe', x('sk_live_', 24)],
  ['stripe webhook', x('whsec_', 32)],
  ['jwt', x('eyJ', 20) + '.' + x('eyJ', 30) + '.' + x('', 43)],
  ['slack hook', x('https://hooks.slack.com/services/T01/B02/', 24)],
]

test('known keys are removed', () => {
  for (const [name, secret] of secrets) {
    assert.equal(redact(`Use ${secret} for the ${name} call.`), 'Use [secret removed] for the ' + name + ' call.', name)
    assert.ok(!redact(`{"k":"${secret}"}`).includes(secret), name)
  }
})

test('pairs, flags, headers, URLs and private keys', () => {
  const cases: [string, string][] = [
    ['password=hunter2xyz', 'password=[secret removed]'],
    ['DB_PASSWORD="correct horse battery"', 'DB_PASSWORD="[secret removed]"'],
    ['the password: Tr0ub4dor&3.', 'the password: [secret removed].'],
    ['{\\"password\\": \\"zx81qpW0\\"}', '{\\"password\\": \\"[secret removed]\\"}'],
    ['token: 9f8e7d6c5b4a3921', 'token: [secret removed]'],
    ['{"apiKey": "q1w2e3r4t5y6"}', '{"apiKey": "[secret removed]"}'],
    ['AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfi', 'AWS_SECRET_ACCESS_KEY=[secret removed]'],
    ['client_secret=abcdefghij', 'client_secret=[secret removed]'],
    ['https://x.test/cb?access_token=zz91kk82mm73&page=2', 'https://x.test/cb?access_token=[secret removed]&page=2'],
    ['mysql --password s3cretPass9 -u root', 'mysql --password [secret removed] -u root'],
    ['Authorization: Bearer abc123def456ghi789', 'Authorization: Bearer [secret removed]'],
    ['postgres://admin:p4ss@w0rd@db.test:5432/app', 'postgres://admin:[secret removed]@db.test:5432/app'],
    ['redis://:mypassword@cache.test', 'redis://:[secret removed]@cache.test'],
  ]
  for (const [input, want] of cases) assert.equal(redact(input), want)
  const kind = 'RSA PRIVATE' + ' KEY'
  const body = 'MIIEowIBAAKCAQEA1234567890abcdefgh\nq9s8d7f6g5h4j3k2l1zxcvbnmasdfghj\n'
  assert.equal(redact(`key:\n-----BEGIN ${kind}-----\n${body}-----END ${kind}-----\ndone`), 'key:\n[secret removed]\ndone')
  assert.equal(redact(`-----BEGIN ${kind}-----\n${body}`), '[secret removed]\n')
})

test('plain word passwords, markdown and spoken forms', () => {
  const cases: [string, string][] = [
    ['password: sunshine', 'password: [secret removed]'],
    ['user: bob, password: sunshine, host: db.test', 'user: bob, password: [secret removed], host: db.test'],
    ['login with bob, pwd: marigold.', 'login with bob, pwd: [secret removed].'],
    ['db:\n  user: root\n  password: bluebird\n  port: 5432', 'db:\n  user: root\n  password: [secret removed]\n  port: 5432'],
    ['passphrase: Wintergreen', 'passphrase: [secret removed]'],
    ['**Password:** hunter2xyz', '**Password:** [secret removed]'],
    ['- **password**: marigold', '- **password**: [secret removed]'],
    ['password: `marigold`', 'password: `[secret removed]`'],
    ['the password is hunter2xyz, thanks', 'the password is [secret removed], thanks'],
    ['the password is "marigold"', 'the password is "[secret removed]"'],
    ['my api key is q1w2e3r4t5y6u7i8o9', 'my api key is [secret removed]'],
    ['API key: q1w2e3r4t5y6', 'API key: [secret removed]'],
    ['secret key: q1w2e3r4t5y6', 'secret key: [secret removed]'],
    ['password = marigold', 'password = [secret removed]'],
    ['export DB_PASSWORD=marigold', 'export DB_PASSWORD=[secret removed]'],
    ['Log in (password=marigold)', 'Log in (password=[secret removed])'],
    ['curl -s -u bob:marigold7 http://x.test', 'curl -s -u bob:[secret removed] http://x.test'],
    ['Server=x;AccountKey=Zm9vYmFyYmF6cXV4MTIz', 'Server=x;AccountKey=[secret removed]'],
  ]
  for (const [input, want] of cases) assert.equal(redact(input), want)
  for (const prefix of ['gsk_', 'xai-', 'sbp_', 'sb_secret_', 'dop_v1_', 'pypi-', 'shpat_', 'lin_api_', 'ntn_', 'GOCSPX-', 'dckr_pat_', 'r8_']) {
    assert.equal(redact(`use ${x(prefix, 36)} now`), 'use [secret removed] now', prefix)
  }
  assert.equal(redact(`bot ${'12345678' + '90'}:${x('', 35)} works`), 'bot [secret removed] works')
})

test('a private key whose start was clipped off is still removed', () => {
  const end = `-----END RSA PRIVATE${' KEY'}-----`
  const body = 'IBAAKCAQEA1234567890abcdefgh\nq9s8d7f6g5h4j3k2l1zxcvbnmasdfghj\nshortTail+/=\n'
  assert.equal(redact(`${body}${end}\ndone`), '[secret removed]\ndone')
  assert.equal(redact(`All good here\n${body}${end}`), 'All good here\n[secret removed]')
})

test('ordinary text survives', () => {
  const safe = [
    'Rename the token column and drop the password field from the form.',
    'The token: a short lived value. The secret: ship early.',
    'password: required. token: expired. secret: string',
    'max_tokens: 4096, tokens=128, tokenizer: "bert-base-uncased"',
    'const token = req.headers.authorization',
    'token: process.env.API_TOKEN, password: z.string().min(8)',
    'client.login(token=token, api_key=api_key)',
    'export API_KEY=$OPENAI_API_KEY and password=<your password>',
    'Fixed in 3f9c2a7e1b4d8f6a0c5e9b2d7a1f4c8e6b3d0a95 yesterday.',
    'session 550e8400-e29b-41d4-a716-446655440000 ended',
    'Edit /Users/sam/code/app/src/auth/token.ts:42 and secrets/README.md',
    'pwd: /home/sam/projects/api',
    'token file: ~/.yours/token, SECRET_PATH=./config/secret.json',
    'Use the task-runner and sk-learn, see https://example.test/risk-assessment-2024-final-report',
    'Basic understanding of bearer tokens is enough.',
    'import { hf_hub_download } from "x"; npm_config_registry',
    'password: must be at least 8 characters',
    'The password: rotate it quarterly. password: optional, token: unused',
    'password: hashed\nemail: string\npassword: SecretStr\npassword: boolean',
    'const user = { email, password: hashed, name }',
    '  password: plainValue,\n  email: address,',
    'login(user, password=entered, token=current)',
    'const password = await prompt()',
    'let password = userInput',
    'if (password===confirmation) return',
    'the password is required and the token is short lived',
    'The password is sha256 hashed, the secret is base64 encoded, password: bcrypt',
    'password is 12-character minimum, password: 8-64',
    'the token is refreshed-on-2024-06-01',
    '"password": "Enter your password"',
    'Reset password: works. Change password: fixed. Forgot password: broken',
    'fetch(url, { credentials: "include" }) and credentials: include',
    'pick a password manager; the secret to speed is caching',
    'We need password: rotate, then ship. password: use argon2 instead',
    'docker run -u 1000:1000 app, curl -u "$USER:$PASS" http://x.test',
    'api key: required, access key: optional, private key: missing',
    'Rename the api key column. The api key is stored in the keychain.',
    'Password: Settings, Password: policy',
    'Never log the password. Password reset is broken.',
    'xai-models-are-listed-in-the-table and pypi-publish-workflow',
    '-----END OF REPORT-----',
    'Contact http://localhost:4111/?q=a@b.test or git@github.com:team/repo.git',
  ]
  for (const s of safe) assert.equal(redact(s), s)
  assert.equal(redact(redact('password=hunter2xyz')), 'password=[secret removed]')
})

test('long hostile input stays fast', () => {
  const inputs = ['a'.repeat(200_000), 'eyJ'.repeat(60_000), 'sk-' + 'a-'.repeat(100_000), '://' + 'a:'.repeat(100_000),
    'token'.repeat(40_000), 'password='.repeat(20_000), 'token' + ' '.repeat(200_000), ('-----BEGIN PRIVATE' + ' KEY-----').repeat(3000), 'a://b:' + 'c'.repeat(200_000)]
  const start = performance.now()
  for (const s of inputs) redact(s)
  assert.ok(performance.now() - start < 3000)
  const units = ['a', 'A1', 'password: sunshine ', 'password is a1', 'token ', '**', 'api key ', 'Bearer a', 'a.', '-----', 'ABCDEFGHIJKLMNOPQRST\\n', 'a1b2c3d4e5f6g7h8\n',
    'https://', '1234567890:', '"password": "', "password: '", 'password: `', '--token ', ' ', '\n', 'eyJabcdefgh.', '-----BEGIN PRIVATE' + ' KEY-----\n', 'gsk_', 'sk-a', 'curl -u ', 'curl ', 'ABCD\n']
  for (const unit of units) {
    const s = unit.repeat(Math.ceil(1_000_000 / unit.length))
    const from = performance.now()
    redact(s)
    assert.ok(performance.now() - from < (process.platform === 'win32' ? 5000 : 2000), `${JSON.stringify(unit)} took ${Math.round(performance.now() - from)} ms`)
  }
})
