---
lat:
  require-code-mention: true
---
# Generic Member Parents

Rust impl methods and Go generic-receiver methods attach to the bare type name, so member links do not depend on how the impl block or receiver spells the type.

## Rust impl types drop generics and paths

Verify `impl` blocks with lifetimes, type parameters, generic arguments, module paths, references, and `dyn` record their methods under the bare type name, which source listings nest under the struct.

## Go receivers drop type arguments

Verify pointer, value, unnamed, and parenthesized generic receivers record their methods under the bare receiver type name.

## Member links resolve bare and legacy spellings

Verify `[[file.rs#Type#method]]` and `[[file.go#Type#Method]]` pass validation and resolve their ranges, while older spellings with generic arguments or paths still resolve and missing members still fail.
