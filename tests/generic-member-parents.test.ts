import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  findSourceSymbol,
  parseSourceSymbols,
  resolveSourceSymbol,
  sourceSymbolsToSections,
} from '@lat.md/core/source-parser';
import { checkMd } from '@lat.md/core/cli/check';

const rust = `pub struct ClientSession<'a> { name: &'a str }
impl ClientSession<'_> { fn method(&self) {} }
impl<'a> ClientSession<'a> { fn named(&self) {} }
pub struct Foo<T>(T);
impl<T: Clone> Foo<T> { fn bounded(&self) {} }
impl<T> Default for Foo<T> { fn default() -> Self { todo!() } }
impl crate::m::Foo<u8> { fn scoped(&self) {} }
impl Display for &mut Foo<u8> { fn fmt(&self) {} }
impl<T> Extend for Vec<T> { fn extend(&mut self) {} }
impl dyn Any { fn is(&self) {} }
impl Marker for [u8] { fn slice(&self) {} }
`;

const go = `package p

type Stack[T any] struct{}

func (s *Stack[T]) Push(v T) {}
func (s Stack[T]) Peek() T { var v T; return v }
func (Stack[T]) Len() int { return 0 }
func (s *(Stack[T])) Pop() {}
`;

const label = (s: { name: string; parent?: string }) =>
  s.parent ? `${s.parent}#${s.name}` : s.name;

describe('generic member parents', () => {
  // @lat: [[tests/generic-member-parents#Generic Member Parents#Rust impl types drop generics and paths]]
  it('records Rust impl methods under the bare type name', async () => {
    const symbols = await parseSourceSymbols('app.rs', rust);
    expect(symbols.map(label)).toEqual([
      'ClientSession',
      'ClientSession#method',
      'ClientSession#named',
      'Foo',
      'Foo#bounded',
      'Foo#default',
      'Foo#scoped',
      'Foo#fmt',
      'Vec#extend',
      'Any#is',
      '[u8]#slice',
    ]);
    const session = sourceSymbolsToSections(symbols, 'app.rs').find(
      (section) => section.heading === 'ClientSession',
    );
    expect(session?.children.map((child) => child.id)).toEqual([
      'app.rs#ClientSession#method',
      'app.rs#ClientSession#named',
    ]);
  });

  // @lat: [[tests/generic-member-parents#Generic Member Parents#Go receivers drop type arguments]]
  it('records Go generic receiver methods under the bare type name', async () => {
    const symbols = await parseSourceSymbols('stack.go', go);
    expect(symbols.map(label)).toEqual([
      'Stack',
      'Stack#Push',
      'Stack#Peek',
      'Stack#Len',
      'Stack#Pop',
    ]);
  });

  // @lat: [[tests/generic-member-parents#Generic Member Parents#Member links resolve bare and legacy spellings]]
  it('resolves bare and legacy member spellings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lat-generic-members-'));
    try {
      const latDir = join(root, 'lat.md');
      await mkdir(latDir);
      await writeFile(join(root, 'app.rs'), rust);
      await writeFile(join(root, 'stack.go'), go);
      await writeFile(
        join(latDir, 'docs.md'),
        [
          '# Members',
          '',
          'See [[app.rs#ClientSession#method]], [[app.rs#ClientSession#named]],',
          '[[app.rs#Foo#bounded]], [[app.rs#Foo#default]], [[app.rs#Foo#scoped]],',
          "[[app.rs#ClientSession<'_>#method]], [[app.rs#Vec<T>#extend]],",
          '[[stack.go#Stack#Push]], and [[stack.go#Stack[T]#Peek]].',
          '',
        ].join('\n'),
      );
      expect((await checkMd(latDir)).errors).toEqual([]);

      const resolved = await resolveSourceSymbol(
        'app.rs',
        'ClientSession#method',
        root,
      );
      expect(resolved.found).toBe(true);
      expect(
        findSourceSymbol('app.rs', resolved.symbols, 'ClientSession#method'),
      ).toMatchObject({ startLine: 2, endLine: 2, parent: 'ClientSession' });
      for (const legacy of [
        "ClientSession<'a>#named",
        'crate::m::Foo<u8>#scoped',
        '&mut Foo<u8>#fmt',
        'dyn Any#is',
        '[u8]#slice',
      ]) {
        expect(
          findSourceSymbol('app.rs', resolved.symbols, legacy),
        ).toBeDefined();
      }
      const goSymbols = await parseSourceSymbols('stack.go', go);
      expect(
        findSourceSymbol('stack.go', goSymbols, '(Stack[T])#Pop'),
      ).toMatchObject({ name: 'Pop', parent: 'Stack' });

      await writeFile(
        join(latDir, 'docs.md'),
        "# Members\n\nSee [[app.rs#ClientSession<'_>#missing]] and [[stack.go#Stack#Missing]].\n",
      );
      expect((await checkMd(latDir)).errors).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
