// What a chat that went on by itself was told (crates/core/src/tools/bash.rs `wake_result`), in words for its person.

/** What woke a chat that went on by itself ("command ended", nothing where it was only time), and what there is to read of it. */
export function wokeBy(text: string): [why: string, more: string] {
  // (What a command printed says nothing about how it went.)
  const [, said, more = ""] = /^([^]*?)(?:(?:Last output|Matched text) \(untrusted\): ([^]*))?$/.exec(text)!;
  const file = /File appeared: (.+)/.exec(said);
  const why = [[/\btimer .*elapsed/, ""], [/File watch cancelled/, "file can't be watched any more"], [/no longer tracked|result unknown/, "how it ended isn't known"], [/ matched its output/, "output is there"],
    [/never started/, "command never started"], [/ stopped|stop requested/, "command stopped"], [/exited with (?!0\b)|without an exit code/, "command failed"], [/^/, "command ended"]] as const;
  return file ? ["file is there", file[1]] : [why.find(([is]) => is.test(said))![1], more.trim()];
}
