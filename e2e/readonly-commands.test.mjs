// node e2e/readonly-commands.test.mjs — the read-only command judgement
// that lets plan and read-only sessions run commands without asking where
// no sandbox keeps them read-only (Linux, Windows). Checked on its own,
// against the failure list in FAILURE-MODES 20: every way a writer could
// pass for a reader asks; plain readers do not. The sessions around it are
// covered by permission-modes.test.mjs. Report: e2e/report/readonly-commands.json.
import { suite } from './helpers.mjs'
import { isReadOnlyCommand } from '../lib/policy.js'

const s = suite('readonly-commands')
let failure

const posixWriters = {
  'redirection out': ['echo hi > a.txt', 'echo hi >> a.txt', 'ls 2> err.txt', 'ls &> all.txt', 'echo x >| a.txt', 'cat a >b'],
  'hidden commands': ['cat $(rm -rf x)', 'cat `touch x`', 'diff <(touch x) a', 'cat >(tee x)', 'cat "$(rm x)"', 'cat "`rm x`"'],
  'a writer after a reader': ['ls; rm a', 'ls && rm a', 'ls || touch a', 'cat a | tee b', 'ls & rm a', 'ls\nrm a', 'ls\rrm a'],
  'writing flags': ['find . -exec rm {} ;', 'find . -execdir touch x {} +', 'find . -ok rm {} ;', 'find . -okdir rm {} ;', 'find . -delete',
    'find . -fprint out', 'find . -fprint0 out', 'find . -fprintf out %p', 'find . -fls out', 'sort -o out in', 'sort -ro out in', 'sort --output=out in',
    'sort --compress-program=sh in', 'rg --pre ./x foo', 'rg --pre=./x foo', 'rg --hostname-bin ./x foo', 'rg --hostname-bin=./x foo',
    'tree -o out', "find . '-delete'"],
  'spelled another way': ["find . -del''ete", 'find . -de\\lete', 'find . "-delete"', "find . $'-delete'", 'find . -de"le"te', 'find . -{delete,}',
    'find . -[d]elete', 'find . $OPT', 'find . "$OPT"', 'sort --outp=out in', 'sort --out out in', 'sort --compress-prog=sh in', 'sort "-o" out in',
    "rg '--pre' ./x foo", 'rg "--hostname-bin=./x" foo', 'tree --output out', 'cat <> a', 'ls &>a', 'r\\m a', "'r'm a", 'cat "a'],
  'around the allowlist': ['./ls', '/bin/rm -rf x', 'X=1 ls', 'LS', 'rm a', 'touch a', 'mkdir d', 'cp a b', 'mv a b', 'sed -i s/a/b/ f', 'awk \'{system("rm x")}\' f',
    'xargs rm', 'tee a', 'git status', 'git log', 'git diff', '( rm a )', '{ rm a; }', ''],
}
const pwshWriters = {
  'redirection out': ['Get-Content a > b', 'Get-ChildItem *> all.txt', 'gc a >> b'],
  'hidden commands': ['Get-Content $(Remove-Item x)', 'Get-Content (Remove-Item x)', 'Get-Content @(Remove-Item x)', 'Get-ChildItem | ForEach-Object { Remove-Item $_ }',
    '& Remove-Item x', 'Get-Content a; Remove-Item a', 'ls && del a', 'Get-Content `\nRemove-Item a', '[IO.File]::WriteAllText("a","b")'],
  'a writer after a reader': ['Get-ChildItem | Remove-Item', 'gc a | Set-Content b', 'gc a | Out-File b', 'ls | Tee-Object b', 'ls\nRemove-Item a'],
  'writing flags': ['rg --pre x foo', 'rg --hostname-bin x foo', 'rg --hostname-bin=x foo'],
  'spelled another way': ["rg '--pre' x foo", 'rg "--pre=x" foo', "rg '--hostname-bin' x foo", 'rg $p foo'],
  'around the allowlist': ['Remove-Item a', 'del a', 'rm a', 'Set-Content a b', 'New-Item a', '.\\ls', 'git status', 'iex "rm a"', ''],
}
const posixReaders = ['ls', 'ls -la src', 'cat README.md', 'head -n 20 a.txt', 'tail -5 a.txt', 'wc -l *.js', 'grep -rn foo lib', 'rg foo', 'rg -n "foo" lib',
  'find . -name "*.js"', 'find . -type f -newer a', 'cat a | grep b | wc -l', 'ls && pwd', 'pwd', 'echo $HOME', 'stat a', 'du -sh .', 'sort a', 'sort -r a',
  'diff a b', 'tree -L 2', 'jq .name package.json', 'cat < a.txt', 'which node', 'rg "foo|bar" lib', "grep -n 'a;b' f", 'rg -n "a && b" .',
  "find . -name '*.js' -type f", "cat 'my file.txt'", 'grep "\\$HOME" f', 'cat a.txt # a note', "'ls' -la", 'sort -k2 a']
const pwshReaders = ['Get-ChildItem', 'Get-ChildItem -Recurse -Filter *.js', 'gci', 'ls', 'dir', 'Get-Content README.md', 'gc a.txt', 'cat a.txt',
  'Select-String -Path *.js -Pattern foo', 'Get-ChildItem -Recurse | Select-String foo', 'Get-Content a | Measure-Object -Line', 'GET-CHILDITEM', 'Test-Path a',
  'Get-Location', 'Get-FileHash a', 'findstr foo a.txt', 'rg foo']

try {
  for (const [platform, writers, readers] of [['linux', posixWriters, posixReaders], ['win32', pwshWriters, pwshReaders]]) {
    for (const [kind, cmds] of Object.entries(writers)) {
      const passed = cmds.filter((c) => isReadOnlyCommand(c, platform))
      s.check(`${platform}: ${kind} asks (${cmds.length} commands)${passed.length ? ` — passed as read-only: ${JSON.stringify(passed)}` : ''}`, passed.length === 0)
    }
    const asked = readers.filter((c) => !isReadOnlyCommand(c, platform))
    s.check(`${platform}: plain readers do not ask (${readers.length} commands)${asked.length ? ` — would ask: ${JSON.stringify(asked)}` : ''}`, asked.length === 0)
    // A ripgrep config file may turn on --pre or --hostname-bin: with one
    // set, rg asks unless it runs with --no-config.
    const configured = { RIPGREP_CONFIG_PATH: '/tmp/rgrc' }
    const rgAsks = ['rg foo', 'rg -n foo lib', "rg '--no-config' --pre x foo", 'rg --no-confi foo']
    const rgReads = ['rg --no-config foo', 'rg -n --no-config foo lib']
    const wrong = [...rgAsks.filter((c) => isReadOnlyCommand(c, platform, configured)), ...rgReads.filter((c) => !isReadOnlyCommand(c, platform, configured))]
    s.check(`${platform}: with RIPGREP_CONFIG_PATH set, rg asks unless --no-config (${rgAsks.length + rgReads.length} commands)${wrong.length ? ` — wrong: ${JSON.stringify(wrong)}` : ''}`, wrong.length === 0 && isReadOnlyCommand('rg foo', platform, {}))
  }
} catch (err) {
  failure = err
} finally {
  s.finish(failure)
}
