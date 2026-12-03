---
"lat.md": patch
"@lat.md/core": patch
---

Rust impl methods and Go generic-receiver methods now resolve under the bare type name, however the impl block or receiver spells the type. `[[app.rs#ClientSession#method]]` matches methods in `impl ClientSession<'_>`, `impl<'a> ClientSession<'a>`, `impl Trait for &ClientSession`, and `impl crate::m::ClientSession`, and `[[stack.go#Stack#Push]]` matches `func (s *Stack[T]) Push()`. Such methods now also appear under their type in source symbol listings. Existing links that spell the type with generic arguments or a path, such as `ClientSession<'_>#method` or `Stack[T]#Push`, keep resolving.
