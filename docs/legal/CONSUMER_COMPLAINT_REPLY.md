# Consumer complaint not resolved — the reply that names the dispute body

Owner: Alethia Labs legal/support

Effective: 2026-12-15

Review cadence: when `CONSUMER_ADR` in `packages/legal/src/commerce.ts` changes, when the Consumer
rights page is re-sealed, and when Bulgaria transposes Directive (EU) 2025/2647

## When to send it

Send this reply when **all** of these hold:

- the customer bought, or tried to buy, as a **consumer** (an individual, not a business);
- they complained to us directly (support case, email to support@ or legal@);
- we have given our final position and it does not resolve the complaint.

This is a legal duty, not a courtesy. ЗЗП чл. 181н, ал. 3 says that when a consumer's complaint to
the trader is not resolved, the trader must give the consumer, **on paper or another durable
medium**, the details of the ADR body that covers it and **say whether it will use that body**. It
transposes Article 13(3) of Directive 2013/11/EU. The Consumer rights page promises the same thing
("we tell you in writing whether we agree").

It applies to consumers in every EU country. The ADR body is the one that covers the trader, so the
General Conciliation Commission in Sofia is the body for a consumer anywhere in the EU (ЗЗП чл. 182,
ал. 2: the general conciliation commissions hear national and cross-border disputes).

## How to send it

- **Durable medium:** an email from support@alethialabs.io to the address on the account or the case.
  An email the consumer can keep is a durable medium. A message shown only inside the console is not.
- **Language:** Bulgarian for a consumer whose billing country is Bulgaria, English for everyone
  else (the same rule as `consumerLocaleFor` in `packages/legal/src/commerce.ts`). Sending both is
  always acceptable.
- **Our default answer is yes: we agree to take part** in a procedure before the commission. Answering
  "no" for a particular case is the maintainer's decision, and the reply must then say "no" plainly.
- Record the reply on the support case. The case history is the evidence that the duty was met.

Fill in the parts in square brackets. Do not change the commission's details: they are the ones
`CONSUMER_ADR` lists and the Consumer rights page shows.

## English

> Subject: Your complaint [case reference] — our final position and where you can take it
>
> Dear [name],
>
> Thank you for your complaint of [date] about [short description].
>
> **Our final position.** [Our position, with the reasons, in plain words.]
>
> We understand that this does not resolve your complaint. You can take the dispute, free of
> charge, to an alternative dispute resolution body:
>
> **General Conciliation Commission, Sofia**
> at the Commission for Consumer Protection (Комисия за защита на потребителите)
> 1 Vrabcha Street, Sofia, Bulgaria
> Website: https://kzp.bg/bg/pomiritelna-komisiya
>
> The commission hears disputes with traders established in Bulgaria, including disputes brought by
> consumers who live in another EU country.
>
> **We agree to take part in a procedure before the commission for this dispute.**
>
> If you live in another EU country, the European Consumer Centre in your country can help you free
> of charge. In Bulgaria it is the European Consumer Centre Bulgaria (https://ecc.bg/); the European
> Commission lists the centre for every other country on its European Consumer Centres Network page.
>
> Using the commission does not affect your right to go to court.
>
> Kind regards,
> [name], Alethia Labs support
> ALETHIA LABS, 9 Sirak Skitnik Street, entrance A, floor 4, apartment 7, 1111 Sofia, Bulgaria
> support@alethialabs.io

## Bulgarian

> Относно: Вашата жалба [номер на случая] — нашата окончателна позиция и къде можете да се обърнете
>
> Уважаеми/Уважаема [име],
>
> Благодарим Ви за жалбата от [дата] относно [кратко описание].
>
> **Нашата окончателна позиция.** [Позицията ни и мотивите за нея, на ясен език.]
>
> Разбираме, че това не решава жалбата Ви. Можете безплатно да отнесете спора до орган за
> алтернативно решаване на спорове:
>
> **Обща помирителна комисия — София**
> към Комисията за защита на потребителите
> ул. „Врабча“ № 1, София
> Интернет страница: https://kzp.bg/bg/pomiritelna-komisiya
>
> Комисията разглежда спорове с търговци, установени в България, включително спорове на
> потребители, които живеят в друга държава от Европейския съюз.
>
> **Съгласни сме да участваме в процедура пред помирителната комисия по този спор.**
>
> Ако живеете в друга държава от Европейския съюз, Европейският потребителски център във Вашата
> държава може да Ви помогне безплатно. В България това е Европейският потребителски център –
> България (https://ecc.bg/); центровете в останалите държави са посочени на страницата на
> Европейската комисия за Мрежата на европейските потребителски центрове.
>
> Обръщането към комисията не засяга правото Ви да се обърнете към съда.
>
> С уважение,
> [име], поддръжка на Alethia Labs
> АЛЕТИЯ ЛАБС, гр. София 1111, р-н Слатина, ул. Сирак Скитник № 9, вх. А, ет. 4, ап. 7
> support@alethialabs.io

## If we do not agree to take part

Replace the bold sentence with:

- English: **We do not agree to take part in a procedure before the commission for this dispute.**
- Bulgarian: **Не сме съгласни да участваме в процедура пред помирителната комисия по този спор.**

Everything else stays: the consumer must still be told which body covers us and how to reach it.
