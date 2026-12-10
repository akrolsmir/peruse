# Convert prod transcript (MAI-2 + old Sonnet 4.6 prompt) into the candidate format
import json
e = json.load(open('data/j576r94frzppmejr78czj7p78n8hs4e3.json'))
names = e['speakerNames']
t = json.loads(e['transcript'])
paras = [{'start': p['start'], 'speaker': names[int(p['speaker'].split('_')[1])] if p.get('speaker') else '?', 'text': p['text']} for p in t]
json.dump({'setup': 'prod', 'paragraphs': paras}, open('out/e_prod.json', 'w'))
print(len(paras))
