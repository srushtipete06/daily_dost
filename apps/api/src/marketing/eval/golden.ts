import type { CopyInput } from '../prompts';
import type { Lang } from './checks';

/**
 * C24 · Golden set: 50 campaign-copy briefs per language, built from 10 business goals × 5
 * tone/offer pairs, so every language is tested on the same mix. Half carry an offer and half do
 * not, which is what catches a model inventing discounts.
 */
const GOALS: Record<Lang, [string, string][]> = {
  en: [
    ['Invite customers to our Diwali collection launch', 'Past clothing buyers in Pune'],
    ['Remind leads to book a free product demo', 'Shop owners who asked about our POS'],
    ['Announce new evening batch timings', 'Parents of students at our coaching class'],
    ['Follow up after a showroom visit', 'Visitors who saw the furniture showroom last week'],
    ['Promote annual maintenance plans', 'Customers whose AC warranty ends this month'],
    ['Share our new weekend opening hours', 'Regular salon customers'],
    ['Ask for feedback on a recent delivery', 'Customers who received an order this week'],
    ['Introduce a new tiffin menu', 'Office workers near Hinjewadi'],
    ['Invite to a home-loan information session', 'Leads who enquired about flats'],
    ['Announce restock of a popular product', 'Customers who were on the waiting list'],
  ],
  hi: [
    ['हमारे दिवाली कलेक्शन के लॉन्च पर ग्राहकों को बुलाना', 'पुणे के पुराने कपड़ा खरीदार'],
    ['लीड्स को मुफ़्त डेमो बुक करने की याद दिलाना', 'POS के बारे में पूछने वाले दुकानदार'],
    ['शाम के नए बैच के समय की जानकारी देना', 'कोचिंग क्लास के छात्रों के माता-पिता'],
    ['शोरूम विज़िट के बाद फ़ॉलो-अप करना', 'पिछले हफ़्ते फ़र्नीचर शोरूम देखने वाले'],
    ['सालाना मेंटेनेंस प्लान का प्रचार', 'जिनकी AC वारंटी इस महीने खत्म हो रही है'],
    ['वीकेंड के नए समय बताना', 'सैलून के नियमित ग्राहक'],
    ['हाल की डिलीवरी पर राय माँगना', 'इस हफ़्ते ऑर्डर पाने वाले ग्राहक'],
    ['नया टिफ़िन मेन्यू बताना', 'हिंजवडी के पास के ऑफ़िस कर्मचारी'],
    ['होम लोन जानकारी सत्र में बुलाना', 'फ़्लैट के बारे में पूछने वाले लीड्स'],
    ['लोकप्रिय प्रोडक्ट वापस स्टॉक में आने की खबर', 'वेटिंग लिस्ट वाले ग्राहक'],
  ],
  mr: [
    ['आमच्या दिवाळी कलेक्शनच्या लॉन्चला ग्राहकांना बोलावणे', 'पुण्यातील जुने कपडे खरेदीदार'],
    ['लीड्सना मोफत डेमो बुक करण्याची आठवण करून देणे', 'POS बद्दल विचारणारे दुकानदार'],
    ['संध्याकाळच्या नव्या बॅचच्या वेळा कळवणे', 'क्लासमधील विद्यार्थ्यांचे पालक'],
    ['शोरूम भेटीनंतर पाठपुरावा करणे', 'गेल्या आठवड्यात फर्निचर शोरूम पाहिलेले ग्राहक'],
    ['वार्षिक देखभाल योजनेचा प्रचार', 'ज्यांची AC वॉरंटी या महिन्यात संपते'],
    ['वीकेंडच्या नव्या वेळा कळवणे', 'सलूनचे नियमित ग्राहक'],
    ['अलीकडील डिलिव्हरीबद्दल अभिप्राय विचारणे', 'या आठवड्यात ऑर्डर मिळालेले ग्राहक'],
    ['नवीन टिफिन मेन्यूची ओळख', 'हिंजवडीजवळचे ऑफिस कर्मचारी'],
    ['गृहकर्ज माहिती सत्रासाठी आमंत्रण', 'फ्लॅटबद्दल चौकशी केलेले लीड्स'],
    ['लोकप्रिय उत्पादन पुन्हा स्टॉकमध्ये आल्याची बातमी', 'वेटिंग लिस्टवरील ग्राहक'],
  ],
};

const STYLES: Record<Lang, [string, string | undefined][]> = {
  en: [['friendly', undefined], ['formal', '10% off till Sunday'], ['warm', undefined], ['short and direct', 'Free delivery on orders above ₹999'], ['festive', 'Flat ₹200 off for returning customers']],
  hi: [['दोस्ताना', undefined], ['औपचारिक', 'रविवार तक 10% छूट'], ['गर्मजोशी भरा', undefined], ['छोटा और सीधा', '₹999 से ऊपर के ऑर्डर पर मुफ़्त डिलीवरी'], ['त्योहार जैसा', 'पुराने ग्राहकों को ₹200 की छूट']],
  mr: [['मैत्रीपूर्ण', undefined], ['औपचारिक', 'रविवारपर्यंत 10% सूट'], ['आपुलकीचा', undefined], ['छोटा आणि थेट', '₹999 पेक्षा जास्त ऑर्डरवर मोफत डिलिव्हरी'], ['सणासुदीचा', 'जुन्या ग्राहकांसाठी ₹200 सूट']],
};

const LANGUAGE_NAME: Record<Lang, string> = { en: 'English', hi: 'Hindi', mr: 'Marathi' };

export interface GoldenCase { id: string; lang: Lang; input: CopyInput }

export const GOLDEN: GoldenCase[] = (Object.keys(GOALS) as Lang[]).flatMap((lang) =>
  GOALS[lang].flatMap(([goal, audience], g) => STYLES[lang].map(([tone, offer], s) => ({
    id: `${lang}-${String(g * 5 + s + 1).padStart(2, '0')}`,
    lang,
    input: { goal, audience, tone, language: LANGUAGE_NAME[lang], ...(offer ? { offer } : {}) },
  }))));
