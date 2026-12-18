    Jet jet(SmVector3d *p)const{
        const auto a=p[3],b=p[1];
        const double det=T(a)*H(b)-H(a)*T(b);
        const double at=H(b)/det,ah=-T(b)/det,bt=-H(a)/det,bh=T(a)/det;
        double x=-a.x*at-b.x*bt,y=-a.x*ah-b.x*bh;
        auto K=[&](SmVector3d e){return -e.x-x*T(e)-y*H(e);};
        const double A=K(p[6]),B=K(p[4]),C=K(p[2]);
        return {-p[0].x,x,y,A*at*at+2*B*at*bt+C*bt*bt,A*at*ah+B*(at*bh+ah*bt)+C*bt*bh,A*ah*ah+2*B*ah*bh+C*bh*bh};
    }
    bool invert(double t,double h,double& u,double& v,SmVector3d *q)const{
        for(int it=0;it<15;it++){
            if(s->EvaluateSimple(SmPoint2d(u,v),1,1,true,true,true,q)!=SM_SUCCESS)return false;
            auto x=t-tx(q[0]),y=h-hy(q[0]);
            if(std::abs(x)+std::abs(y)<1e-10)
                return s->EvaluateSimple(SmPoint2d(u,v),2,2,true,true,true,q)==SM_SUCCESS;
            auto det=T(q[2])*H(q[1])-T(q[1])*H(q[2]);
            if(std::abs(det)<1e-8)return false;
            u=std::clamp(u+(x*H(q[1])-y*T(q[1]))/det,0.,1.);
            v=std::clamp(v+(y*T(q[2])-x*H(q[2]))/det,0.,1.);
        }
        return false;
    }
    Mark stationMark(double z)const{
        auto a=std::min_element(edge.begin(),edge.end(),[&](const Mark&a,const Mark&b){
            return std::abs(a.l-z)<std::abs(b.l-z);
        });
        return *a;
    }
    // For each angular station use a quintic section. The first three
    // poles at each end specify position, slope and second derivative.
    SmBSplineSurface* blend(double lo,double hi,int n,double span){
        SmTArray<SmPoint3d> poles;
        SmTArray<ULONG> mu,mv;
        SmTArray<double> ku,kv;
        const double L=length(),end=frame[5],r=frame[7];
        std::vector<double> P((n+1)*18),D(P.size());
        for(int i=0;i<=n;i++){
            double z=lo+(hi-lo)*i/n,angle=std::clamp((z-end)/r,0.,M_PI);
            const double x=std::sin(angle),y=std::cos(angle);
            Mark seed=stationMark(z);
            for(int side=0;side<=1;side++){
                const double delta=side?span:-span;
                double t=std::min({end,z,L-z})+(r+(side?0:span))*x,h=(r+(side?0:span))*y;
                SmVector3d q[9];
                if(!invert(t,h,seed.u,seed.v,q))return nullptr;
                auto J=jet(q);
                for(int k=0;k<3;k++){
                    int j=i*18+3*(side?5-k:k);
                    const double d=delta*k/5;
                    P[j]=-J.w-d*J.first(x,y)-(k==2?span*span*J.second(x,y)/20:0);
                    P[j+1]=q[0].y+d*(frame[2]*x+frame[1]*y);
                    P[j+2]=q[0].z+d*(frame[1]*x-frame[2]*y);
                }
            }
        }
        // C2 interpolating cubic in the longitudinal direction, converted
        // to piecewise Bezier form. No samples are edited after evaluation.
        for(int k=0;k<18;k++){
            auto p=[&](int i){return P[i*18+k];};
            auto d=[&](int i)->double&{return D[i*18+k];};
            std::vector<double> f(n+1);
            d(0)=(-25*p(0)+48*p(1)-36*p(2)+16*p(3)-3*p(4))/12;
            d(n)=(25*p(n)-48*p(n-1)+36*p(n-2)-16*p(n-3)+3*p(n-4))/12;
            for(int i=1;i<n;i++){
                f[i]=1/(4-f[i-1]);
                d(i)=(3*(p(i+1)-p(i-1))-d(i-1))*f[i];
            }
            for(int i=n-1;i>=1;i--)d(i)-=d(i+1)*f[i];
        }
        for(int i=0;i<=n;i++){
            mu.Add(i==0||i==n?4:3);ku.Add(double(i)/n);
            for(int a=(i==0?0:-1);a<=(i==n?0:1);a++)for(int k=0;k<6;k++){
                int j=i*18+3*k;
                auto at=[&](int x){return P[j+x]+a*D[j+x]/3;};
                poles.Add(SmPoint3d(at(0),at(1),at(2)));
                stripPoles.insert(stripPoles.end(),{at(0),at(1),at(2)});
            }
        }
        mv.Add(6);mv.Add(6);kv.Add(0.);kv.Add(1.);
        SmBSplineSurface *patch=nullptr;
        if(SmBSplineSurface::CreateCanonical(*SmApiGetOrCreateContext(),3,5,poles,SM_SF_UNSPECIFIED,
              mu,mv,ku,kv,SM_KT_PIECEWISE_BEZIER_KNOTS,nullptr,nullptr,patch)!=SM_SUCCESS)return nullptr;
        return patch;
    }
    bool verify(SmBSplineSurface* patch,double lo,double hi,int n){
        for(int i=0;i<=4*n;i++){
            SmVector3d p[9],q[9];
            const double u=double(i)/(4*n),l=lo+u*(hi-lo);
            if(patch->EvaluateSimple(SmPoint2d(u,0),2,2,true,true,true,p)!=SM_SUCCESS)return false;
            auto a=stationMark(l);
            if(!invert(tx(p[0]),hy(p[0]),a.u,a.v,q))return false;
            auto A=jet(p),B=jet(q);
            const double dot=1+A.t*B.t+A.h*B.h;
            const double N=std::sqrt((1+A.t*A.t+A.h*A.h)*(1+B.t*B.t+B.h*B.h));
            double kmax=0;
            for(int j=0;j<24;j++){
                double x=std::cos(j*M_PI/24),y=std::sin(j*M_PI/24);
                auto k=[&](Jet J){return J.second(x,y)/(std::sqrt(1+J.t*J.t+J.h*J.h)*(1+std::pow(J.first(x,y),2)));};
                kmax=std::max(kmax,std::abs(k(A)-k(B)));
            }
            jointReport.insert(jointReport.end(),{l,std::abs(A.w-B.w),std::acos(std::clamp(dot/N,-1.,1.))*180/M_PI,kmax});
        }
        return true;
    }
