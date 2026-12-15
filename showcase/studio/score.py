"""Original 120 BPM score, synthesized cue by cue. No samples."""
import numpy as np
from scipy.signal import butter, sosfilt
from scipy.io.wavfile import write
from pathlib import Path
rng=np.random.default_rng(51)
sr=48000
mix=np.zeros((61*sr,2))
pi=2*np.pi
def add(start,y,pan=0):
    i=int(sr*start)
    y=y[:len(mix)-i]
    mix[i:i+len(y)]+=y[:,None]*np.sqrt([1-pan,1+pan])
def clock(d):
    return np.arange(int(sr*d))/sr
def note(s,key,d,vol=.1,pan=0,kind='key'):
    t=clock(d)
    f=440*2**((key-69)/12)
    p=pi*t*f
    if kind=='key':
        y=np.sin(p+1.4*np.sin(p*2)*np.exp(-9*t))+.23*np.sin(p*2.003)+.12*np.sin(p*.998)
        env=np.exp(-2.8*t)
    elif kind=='bass':
        y=np.sin(p+.25*np.sin(p))+.26*np.sin(2*p)+.09*np.sin(p*3)
        env=np.exp(-2*t)
    elif kind=='bell':
        y=np.sin(p)+.36*np.sin(2.01*p)*np.exp(-10*t)+.24*np.sin(3.99*p)*np.exp(-16*t)
        env=np.exp(-5.6*t)
    else:
        y=(np.sin(.997*p)+np.sin(1.004*p)+np.sin(p))*.37
        env=np.minimum(1,t*3)*np.exp(-.75*t)
    add(s,vol*y*env*np.minimum(1,t*220)*np.minimum(1,(d-t)*26),pan)
def noise(d,f,high=False):
    return sosfilt(butter(2,f,'high' if high else 'low',fs=sr,output='sos'),rng.normal(size=int(sr*d)))
def tap(s,level=1):
    t=clock(.08)
    add(s,(.075*noise(.08,5500)+.065*np.sin(pi*740*t))*np.exp(-95*t)*level,.2)
def ping(s):
    note(s,83,.54,.119,-.12,'bell')
    note(s+.104,88,.72,.105,.16,'bell')
def air(s):
    t=clock(.55)
    add(s-.34,noise(.55,2100)*np.sin(np.pi*t/.55)**4*.062,-.18)
chords=[(41,[57,60,64,67]),(43,[55,59,62,69]),(40,[55,59,62,67]),(45,[57,60,64,71]),
        (38,[53,57,60,64]),(43,[53,57,60,62]),(36,[52,55,59,62]),(36,[52,57,60,64])]
motifs=[[76,79,81,84],[81,79,74,71],[74,76,79,83],[84,81,79,76],[77,76,72,69],[71,74,79,81],[79,76,74,72],[72,76,79,84]]
for b in range(30):
    s=2*b
    idx=(b-2)%8 if b>=2 else b
    if b>=27:idx=[4,5,6][b-27]
    root,ch=chords[idx]
    sparse=b in (0,1,6,7,17,20,27,29)
    for k,n in enumerate(ch):
        note(s+.026*k,n,1.88,.049,(k-1.5)*.32)
        if sparse or b>=20:note(s,n+12,2.32,.016,(1.5-k)*.4,'pad')
        if not sparse:note(s+1.28+.012*k,n,.46,.031,(1.5-k)*.34)
    note(s,root,1.68 if sparse else .82,.134,0,'bass')
    if not sparse:
        note(s+.79,root+12,.33,.066,0,'bass')
        note(s+1.25,root+7,.56,.082,0,'bass')
        for k in (0,.78,1.25):
            t=clock(.4)
            add(s+k,.245*np.sin(pi*(51*t-2.4*np.exp(-37*t)))*np.exp(-12*t))
        for k in (.5,1.5):
            t=clock(.18)
            add(s+k,.086*(noise(.18,8300)*np.exp(-25*t)+np.sin(pi*186*t)*np.exp(-35*t)),.12)
            tap(s+k+.013,.8)
        for k in range(8):
            t=clock(.06)
            add(s+k*.25+(k%2)*.027,noise(.06,8700,True)*(.037 if k%2 else .015)*np.exp(-57*t),-.38)
    if b not in (1,6,7,8,20,29):
        for j,k in enumerate([.03,.775,1.03,1.77] if b%2==0 else [.275,.53,1.28,1.53]):
            if (b+j)%5==2:continue
            note(s+k,motifs[idx][j],.68,.064,(-1)**j*.23,'bell' if b<18 else 'key')
for s in [4.65,8.47,16.55,20.75,42.05,46.55,51.05]:ping(s)
for s in [6.68,10.63,19,26,30,36.1,38,54.1]:tap(s,1.5)
for s in [4,12,16,22,28,34,41,45.5,50,55]:air(s)
for s in np.linspace(12.46,15.52,11):note(s,81,.12,.04,0,'bell')
for s in [1.05,1.16,1.28,1.36,1.5,1.63,1.8]:tap(s)
for j,k in enumerate([72,76,79,83,84]):note(57.98+.117*j,k,1.6,.082,j*.22-.44,'bell')
for delay,gain in [(.187,.106),(.379,.078),(.568,.04)]:
    n=round(delay*sr)
    mix[n:]+=mix[:-n,::-1]*gain
mix=mix[:60*sr]
mix[-sr:]*=np.linspace(1,0,sr)[:,None]
out=np.tanh(1.9*mix)
write(Path(__file__).resolve().parents[2]/'tmp/aidy-film/music.wav',sr,(out*30000).astype('int16'))
