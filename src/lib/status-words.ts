// A status or FYI message owes no reply ("In the car now!" is where someone is, not a question).
// No question, no ask, and it reads as where they are or an acknowledgement: "in the car now", "on my way", "here",
// "ok thanks". A real ask ("Can you grab milk?", "Pick up milk", "When are you home?") still owes one.

const ASK = /\?|\b(can|could|would|will you|should|please|pls|plz|need|needs|send|bring|grab|get|pick|buy|call|text|tell|let me know|lmk|when|what|where|which|who|why|how|do you|are you|did you|want|wanna)\b/i;
const STATUS = /^(?:(?:i'?m|im|we'?re|were|just|now|ok(?:ay)?|k|hey|hi|so|yes|yeah|yep)[\s,]+)*(?:in (?:the )?(?:car|uber|lyft|cab|taxi|train|line|meeting|class)|on (?:my|our|the) way|omw|here|home|back|out|up|off|leaving|left|heading (?:out|home|over|back)|almost (?:there|home|done)|running (?:late|behind)|be there (?:soon|in)|boarding|landed|parked|outside|downstairs|upstairs|at (?:the |work|home|school)|getting (?:gas|coffee|food|ready)|done|finished|ok(?:ay)?|k|kk|thanks?|thank you|thx|ty|got it|sounds good|cool|great|perfect|nice|awesome|lol|haha|no worries|np|love you|ily|good ?night|gn|good morning|yes|yep|yeah|sure|will do)\b/i;

/** True for a short status or acknowledgement with no question and no ask in it. Pure. */
export function isStatusOnly(text: string | null | undefined): boolean {
  const t = String(text ?? '').replace(/￼/g, ' ').replace(/[\p{Extended_Pictographic}‍️]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 80 || ASK.test(t)) return false;
  return STATUS.test(t.replace(/^[^\p{L}]+/u, ''));
}
