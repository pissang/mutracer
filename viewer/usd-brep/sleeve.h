#include "jet.h"
// A U-shaped parameter chart on the same uncut SMLib face. Its Jacobian is
// inverted in the axle frame before generating any faces in the opening band.
struct Sweep {
    const double* frame = nullptr;
    double width = 0;
    static constexpr double start = -2.0;
    struct Mark {double u,v,t,h,d,l; unsigned id;};
    std::vector<Mark> edge;
    double length()const{return 2*frame[5]+M_PI*frame[7];}
    double station(double t,double h)const{
        const double x=t-frame[5];
        if(x<=0)return h>0?t:length()-t;
        return frame[5]+frame[7]*std::atan2(x,h);
    }
    double T(const SmVector3d& p)const{return p.z*frame[1]+p.y*frame[2];}
    double H(const SmVector3d& p)const{return p.y*frame[1]-p.z*frame[2];}
    double tx(const SmVector3d& p)const{return T(p)-frame[3]*frame[1]-frame[4]*frame[2];}
    double hy(const SmVector3d& p)const{return H(p)-frame[4]*frame[1]+frame[3]*frame[2]-frame[6];}
    void mark(double u,double v,const SmVector3d& p,unsigned id){
        if(!frame||p.x>-20.1)return;
        double t=tx(p),h=hy(p);
        double d=std::hypot(std::max(0.,t-frame[5]),h)-frame[7];
        if(t<start-1||d>width+1e-5||d< -1e-5)return;
        if(t>start+1e-5 && d<width-.0001)return;
        edge.push_back({u,v,t,h,d,station(t,h),id});
    }
    #include "blend.h"
    int fill(int sign){
        if(!frame)return 0;
        if(edge.size()<10)return -5;
        const double L=length(), end=frame[5],r=frame[7];
        auto order=[&](const Mark& m){
            if(m.l < 0)return m.l+m.d-width;
            if(m.l>L)return m.l+width-m.d;
            return m.l;
        };
        std::sort(edge.begin(),edge.end(),[&](const auto&a,const auto&b){return order(a)<order(b);});
        while(edge.size()>2 && edge[1].d<1e-5)edge.erase(edge.begin());
        while(edge.size()>2 && edge[edge.size()-2].d<1e-5)edge.pop_back();
        if(edge.front().d>1e-5||edge.back().d>1e-5)return -6;
        const double inset=.27, t0=start+inset;
        const int straight=52, round=88, n=straight*2+round, m=10;
        std::vector<Mark> grid;
        jointReport.clear();stripPoles.clear();
        const double breaks[]={t0,end,L-end,L-t0};
        for(int piece=0;piece<3;piece++){
            const int len=piece==1?round:straight;
            const double lo=breaks[piece],hi=breaks[piece+1];
            const int spans=3*len; auto* patch=blend(lo,hi,spans,width-inset);
            if(!patch)return -10;
            if(!verify(patch,lo,hi,spans)){delete patch;return -11;}
            for(int j=piece?1:0;j<=len;j++){
                const double z=lo+(hi-lo)*j/len;
                Mark seed=stationMark(z);
                for(int k=0;k<=m;k++){
                    SmVector3d q[4];
                    if(patch->EvaluateSimple(SmPoint2d(double(j)/len,double(k)/m),1,1,true,true,true,q)!=SM_SUCCESS){delete patch;return -12;}
                    auto p=q[0],a=q[2],b=q[1];
                    const double t=tx(p),h=hy(p),d=(width-inset)*(1.-double(k)/m);
                    // The chart has opposite orientation to the housing in some parameterizations.
                    SmVector3d src[9];
                    if(!invert(t,h,seed.u,seed.v,src)){delete patch;return -13;}
                    grid.push_back({seed.u,seed.v,t,h,d,z,unsigned(out.size()/6)});
                    double nx=a.y*b.z-a.z*b.y,ny=a.z*b.x-a.x*b.z,nz=a.x*b.y-a.y*b.x;
                    const double sense=nx*sign>0?-1:1;
                    out.insert(out.end(),{p.x,p.y,p.z,nx*sense,ny*sense,nz*sense});
                }
            }
            delete patch;
        }
        auto emit=[&](Mark a,Mark b,Mark c,int diag){
            double det=(b.u-a.u)*(c.v-a.v)-(b.v-a.v)*(c.u-a.u);
            if(det*sign<0){std::swap(b,c);if(diag>1)diag=5-diag;}
            connectivity.insert(connectivity.end(),{a.id,b.id,c.id});
            diagonal.push_back(diag);
        };
        for(int j=0;j<n;j++)for(int k=0;k<m;k++){
            int a=j*(m+1)+k,b=a+m+1;
            emit(grid[a],grid[b],grid[a+1],1);
            emit(grid[a+1],grid[b],grid[b+1],3);
        }
        // Stitch the irregular UV cut to the regular ring with a single
        // strip of explicit triangles, using the cut's original vertex IDs.
        std::vector<Mark> path;
        for(int k=m;k>0;k--)path.push_back(grid[k]);
        for(int j=0;j<=n;j++)path.push_back(grid[j*(m+1)]);
        for(int k=1;k<=m;k++)path.push_back(grid[n*(m+1)+k]);
        size_t a=0,b=0;
        while(a+1<edge.size()||b+1<path.size()){
            if(a+1<edge.size() && (b+1==path.size() || order(edge[a+1])<order(path[b+1]))){
                emit(edge[a],edge[a+1],path[b],0);++a;
            }else{emit(edge[a],path[b],path[b+1],0);++b;}
        }
        return 1;
    }
};
