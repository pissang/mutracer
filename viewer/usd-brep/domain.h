// Surface parameter domain. Analytic profiles are supplied before any facets
// exist. Use S(u,v) to locate intersections and Su x Sv for every normal.
#include <algorithm>
#include <cmath>
#include <map>
namespace {
struct Site { double u, v, level; unsigned id; };
std::vector<unsigned> connectivity;
std::vector<unsigned char> diagonal;
std::vector<unsigned> gridAddress;
#include "sleeve.h"
Sweep sweep;
double level(const SmVector3d& p, int count) {
    double d = 1e8;
    for (int i = 0; i < count; ++i) {
        const double* q = points + 8*i;
        double a;
        if (q[0] == 0) { // sheared rounded rectangle
            const double dx = std::abs(p.x) - .5*q[1] + q[4];
            const double dz = std::abs(p.z - p.x*q[5] - .5*(q[2]+q[3])) - .5*(q[3]-q[2]) + q[4];
            a = std::max(dx,dz) <= 0 ? -q[4] :
                std::sqrt(std::max(0.,dx)*std::max(0.,dx)+std::max(0.,dz)*std::max(0.,dz))-q[4];
        } else if (q[0] == 2) { // straight guides with a tangent semicircular end
            const double t=q[1]*(p.z-q[3])+q[2]*(p.y-q[4]);
            const double h=q[1]*(p.y-q[4])-q[2]*(p.z-q[3]);
            const double x=std::max(0.,t-q[5]), y=h-q[6];
            a=std::max({p.x+20.,-15.98-t,std::sqrt(x*x+y*y)-q[7]});
            if(sweep.frame==q)
                a=std::min(a,std::max({p.x+20.,Sweep::start-t,std::hypot(x,y)-q[7]-sweep.width}));
        } else if (q[0] == 4) { // Half-space behind the grip edge, ending at the wheel frame
            const double t=q[1]*(p.z-q[3])+q[2]*(p.y-q[4]);
            const double h=q[1]*(p.y-q[4])-q[2]*(p.z-q[3]);
            a=std::max({p.x+20.,q[5]-t,t-q[6],q[7]-h,h-1.});
        } else if (q[0] == 3) { // rocker, distinct nose and inside radii
            const double x=q[1]*(p.z-3.9)+q[2]*(p.y-39.55)-q[3];
            const double y=q[1]*(p.y-39.55)-q[2]*(p.z-3.9)-q[4];
            const double r=x*q[5]>0 ? q[6] : q[7];
            const double u=std::abs(x)-std::abs(q[5])+r, v=std::abs(y)-q[6]+r;
            a=std::max(p.x+20.,std::hypot(std::max(u,0.),std::max(v,0.))+std::min(0.,std::max(u,v))-r);
        } else { // ruled slot between two linear guides
            const double t = (p.z-q[1])/(q[2]-q[1]);
            a = std::max({q[1]-p.z,p.z-q[2],q[3]+(q[5]-q[3])*t-p.x,
                          p.x-q[4]-(q[6]-q[4])*t,q[7]-p.y});
        }
        d = std::min(a,d);
    }
    return d;
}
}
API unsigned* addressData(){return gridAddress.data();}
API unsigned char* diagonalData(){return diagonal.data();}
API unsigned* indexData() { return connectivity.data(); }
API int indexSize() { return connectivity.size(); }
API int domain(int nu, int nv, int count, int sign, double v0, double v1, int density,double band) {
    if (nu<1 || nv<1 || count<1 || count>12) return -1;
    out.clear();
    connectivity.clear();
    diagonal.clear();gridAddress.clear();
    sweep=Sweep{};
    if(band>0)for(int j=0;j<count;j++)if(points[8*j]==2){sweep.frame=points+8*j;sweep.width=band;}
    std::vector<Site> sites;
    std::map<std::pair<unsigned,unsigned>,unsigned> crossings;
    bool ok = true;
    auto evaluate = [&](double x, double y, bool boundary) {
        SmVector3d q[4];
        if (s->EvaluateSimple(SmPoint2d(x,y),1,1,true,true,true,q)!=SM_SUCCESS) {
            ok=false; return Site{x,y,-1.,0};
        }
        const auto p=q[0], u=q[2], v=q[1];
        const double f=level(p,count);
        const unsigned id=out.size()/6;
        if (boundary || f>=0)
            out.insert(out.end(),{p.x,p.y,p.z,u.y*v.z-u.z*v.y,u.z*v.x-u.x*v.z,u.x*v.y-u.y*v.x});
        if(boundary)sweep.mark(x,y,p,id);
        return Site{x,y,f,id};
    };
    // Insert complete parameter lines before tracing the trim curves.
    // Unshared samples at a local refinement boundary would leave T-junctions.
    std::vector<double> ordinates;
    for (int j=0; j<nv; ++j) {
        double v = double(j)/nv;
        int n = v>=v0 && v<v1 ? std::clamp(density,1,8) : 1;
        for (int k=0; k<n; ++k) ordinates.push_back((j+double(k)/n)/nv);
    }
    ordinates.push_back(1.);
    nv=int(ordinates.size())-1;
    for(int i=0;i<=nu;i++) for(int j=0;j<=nv;j++){
        auto pt=evaluate(double(i)/nu,ordinates[j],false);
        sites.push_back(pt);
        if(pt.level>=0)gridAddress.push_back((i<<16)|j);
    }
    if(!ok) return -2;
    auto root = [&](unsigned a, unsigned b) {
        if(a>b)std::swap(a,b);
        auto key=std::make_pair(a,b);
        auto hit=crossings.find(key);
        if(hit!=crossings.end())return hit->second;
        const auto A=sites[a], B=sites[b];
        if(std::abs(A.level)<1e-10 && A.level>=0)return A.id;
        if(std::abs(B.level)<1e-10 && B.level>=0)return B.id;
        double lo=0,hi=1;
        for(int j=0;j<24;j++){
            double t=.5*(lo+hi);
            SmVector3d p[1];
            if(s->EvaluateSimple(SmPoint2d(A.u+t*(B.u-A.u),A.v+t*(B.v-A.v)),0,0,true,true,true,p)!=SM_SUCCESS){
                ok=false; return 0u;
            }
            if((level(p[0],count)<0)==(A.level<0))lo=t;
            else hi=t;
        }
        double t=.5*(lo+hi);
        return crossings[key]=evaluate(A.u+t*(B.u-A.u),A.v+t*(B.v-A.v),true).id;
    };
    // Trace the retained part of each UV cell. Each crossing belongs to
    // both incident cells. No spatial triangle or edge is ever split.
    auto cell = [&](unsigned a, unsigned b, unsigned c,int pair) {
        unsigned ring[4],n=0,prev=c;
        for(unsigned k:{a,b,c}){
            if((sites[prev].level<0)!=(sites[k].level<0))ring[n++]=root(prev,k);
            if(sites[k].level>=0)ring[n++]=sites[k].id;
            prev=k;
        }
        for(unsigned j=2;j<n;j++){
            auto x=ring[0], y=ring[j-1], z=ring[j];
            if(x==y || x==z || y==z)continue;
            int diag=n==4?(j==2?2:3):pair;
            if(sign<0){std::swap(x,y);if(diag==1||diag==2)diag=3-diag;}
            diagonal.push_back(diag);
            connectivity.insert(connectivity.end(),{x,y,z});
        }
    };
    for(int i=0;i<nu;i++)for(int j=0;j<nv;j++){
        unsigned a=i*(nv+1)+j,b=a+nv+1;
        const bool intact=sites[a].level>=0&&sites[b].level>=0&&sites[a+1].level>=0&&sites[b+1].level>=0;
        cell(a,b,a+1,intact?1:0);cell(a+1,b,b+1,intact?3:0);
    }
    int status=sweep.fill(sign);if(status<0)return status;
    gridAddress.resize(out.size()/6,0xffffffffu);
    return ok ? int(out.size()) : -3;
}
