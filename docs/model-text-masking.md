# Personal data in text for a model (EK1-06)

Switch `MODEL_TEXT_MASKING`, OFF, only the literal `true` is ON; the same value on the api and the worker. OFF: every request is
byte for byte what it was.

## What happens
Before a request leaves for a model, values found by their shape are replaced by marks: `[EMAIL_1]`, `[PHONE_1]`, `[IBAN_1]`,
`[CARD_1]`, `[ID_1]`. The same value gets the same mark within one request. In the answer, and in the arguments of the tool calls
the model asks for, marks become values again, so the person and the tools see the real ones. One line in the system prompt tells
the model to use the marks as they stand. If the text already holds such marks, others are used (`[EMAILX_1]`).

It covers the system prompt, all messages, tool results and earlier tool calls, for every provider, also a local one (its address
may be on another machine), and the local Claude program. The table of marks exists only in memory for that one request; it is
neither stored nor logged. A provider that repeats the request in an error repeats marks. The spend hold is measured on the text
that is sent. With the switch on `/media/generate` refuses text with the same kinds of values, beside what it refused before
(a voice cannot speak a mark). Code: `lib/personal-data.ts` (the detector), `lib/model-text.ts` (a request).

## What is found
- e-mail addresses with a domain that ends in letters;
- phone numbers: international with `+` or `00`; Turkish with the 0, with 90, or a mobile number written in groups; North American
  in groups; other national numbers that start with 0 (ten digits, or in groups);
- IBANs of the countries in the registry, with a correct checksum;
- payment cards of 13 to 19 digits with a correct check digit; Turkish identity numbers with correct check digits.

## What is NOT found
Nobody may promise more than the list above.
- names, user names, postal addresses, birth dates, health or other free descriptions of a person;
- identity, passport, tax and customer numbers of other countries; bank account numbers that are no IBAN; IP addresses;
- numbers in another shape: ten Turkish digits without the 0 and without spaces, national numbers that do not start with 0
  (Spain, Poland, India and others) unless written with `+` or `00`, digits written as words or in non-Latin digits, or split by a line break;
- values that are encoded: `%40` or `@` for the @, base64, an address with quotes or on a bare IP;
- a value typed with one wrong digit (checksum), or cut in two by another process;
- text that goes elsewhere: embeddings for the memory search (Voyage), web search and research requests, image prompts of the OpenAI
  image tool, voice calls, connectors, and work an own computer does with its own coding programs;
- the definitions of tools (names, descriptions, schemas), pictures, sound and files;
- text already sent before the switch was turned on.

A number that only looks like one of these is masked too. The person sees no difference, but the model cannot calculate with it or
judge it ("is this address valid?"). A mark that the model changes or invents stays visible as a mark.
