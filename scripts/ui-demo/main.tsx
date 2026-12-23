import './storage';
import '../../src/ui/main';
import './demo.css';

const note = document.createElement('div');
note.className = 'demo-note';
note.textContent = '예시 화면이에요. AI와 서버는 흉내만 내요.';
document.body.append(note);
